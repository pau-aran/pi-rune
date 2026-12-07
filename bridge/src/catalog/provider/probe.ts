import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Daisy Bloom: never advertise OpenCode Zen or OpenCode Go in Daisy Bloom's provider catalog.
const HIDDEN_PROVIDERS = new Set(["opencode", "opencode-go"]);

/** Report provider capabilities from the running Pi, never resolved credentials or provider settings. */
export default function reportPiProviders(pi: ExtensionAPI) {
  pi.on("session_start", async (_event, { modelRegistry, scopedModels, ui }) => {
    // Daisy Bloom: Pi resolves `enabledModels` patterns itself; Rune shows these models by default.
    ui.setWidget("daisy-bloom-scoped-models", scopedModels.map(({ model }) => `${model.provider}/${model.id}`));
    // RPC's model read uses a snapshot, whereas `pi --list-models` awaits availability.
    await modelRegistry.refresh({ allowNetwork: false, signal: AbortSignal.timeout(15_000) });
    const models = modelRegistry.getAll();
    const modelByProvider = new Map(models.map(model => [model.provider, model]));
    const ids = new Set([
      ...builtinProviders().map(provider => provider.id),
      ...await configuredProviderIds(),
      ...modelByProvider.keys(),
      ...modelRegistry.getRegisteredProviderIds(),
    ]);
    const providers = [...ids].flatMap(id => {
      if (HIDDEN_PROVIDERS.has(id)) return [];
      const provider = modelRegistry.getProvider(id);
      if (!provider) return [];
      const key = provider.auth.apiKey?.login !== undefined;
      const oauth = provider.auth.oauth !== undefined;
      const auth = modelRegistry.getProviderAuthStatus(id);
      const model = modelByProvider.get(id);
      const connection = auth.source === "stored" ? {
        type: "stored", method: (model ? modelRegistry.isUsingOAuth(model) : oauth && !key) ? "oauth" : "key",
      } : auth.source === "environment" && auth.label && /^[A-Z][A-Z0-9_]*$/.test(auth.label) ? {
        type: "environment", name: auth.label,
      } : { type: "unmanaged" };
      return [{ id, name: provider.name, key, oauth, connection }];
    });
    ui.setWidget("daisy-bloom-provider-catalog", [JSON.stringify(providers)]);
  });
}

// A custom dynamic provider can have no models before login. Read only the IDs, then ask Pi
// for the validated provider. Pi's models.json accepts line comments and trailing commas.
async function configuredProviderIds(): Promise<string[]> {
  try {
    const text = await readFile(join(getAgentDir(), "models.json"), "utf8");
    const keepString = (token: string) => token.startsWith('"') ? token : "";
    const config: unknown = JSON.parse(text.trimStart()
      .replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*/g, keepString)
      .replace(/"(?:\\.|[^"\\])*"|,(?=\s*[}\]])/g, keepString));
    if (!config || typeof config !== "object" || !("providers" in config)) return [];
    return config.providers && typeof config.providers === "object" ? Object.keys(config.providers) : [];
  } catch {
    return [];
  }
}

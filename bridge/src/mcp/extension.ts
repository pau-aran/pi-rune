// The Pi extension that gives Daisy Bloom's Pi processes the MCP catalog's tools. The bridge starts every
// Pi it spawns with `--extension <this file>`, DAISY_BLOOM_URL (the bridge), DAISY_BLOOM_SESSION_ID and
// DAISY_BLOOM_MCP_TOKEN (proof of that session, see `routes.ts`).
//
// The bridge holds the MCP clients (`host.ts`); this extension registers each connected server's
// tools under the server's namespace (`snowflake_*`, `bigquery_*`, `databricks_*`) and sends each
// call to the bridge over loopback. Servers connect, disconnect and toggle while Pi runs, so the
// tools are synced before each run (retrying servers that failed) and each turn.
//
// This file runs inside Pi, not the bridge: it imports nothing but Pi's types.

import type { ExtensionAPI, ToolAnnotations, ToolDefinition } from "@earendil-works/pi-coding-agent";

type Definition = {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  namespace: { name: string; description: string };
  annotations?: ToolAnnotations;
  promptGuidelines?: string[];
};
type Reply = { content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>; isError: boolean };

export default function daisyBloomMcp(pi: ExtensionAPI) {
  const { DAISY_BLOOM_URL: base, DAISY_BLOOM_SESSION_ID: session } = process.env;
  // Shell commands Pi spawns inherit `process.env` when they run (Pi's `getShellEnv`), so the token
  // leaves it here; the global keeps it for a `/reload`, which runs this factory again.
  const stash = globalThis as { daisyBloomMcpToken?: string };
  const token = stash.daisyBloomMcpToken = process.env.DAISY_BLOOM_MCP_TOKEN ?? stash.daisyBloomMcpToken;
  delete process.env.DAISY_BLOOM_MCP_TOKEN;
  if (!base || !session || !token) return;
  // A bridge listening on every interface is reached on loopback.
  const url = new URL(base);
  if (url.hostname === "0.0.0.0" || url.hostname === "[::]") url.hostname = "127.0.0.1";
  const headers = { authorization: `Bearer ${token}`, "x-daisy-bloom-session": session, "content-type": "application/json" };
  const bridge = (path: string, init?: RequestInit) => fetch(new URL(path, url), { ...init, headers });
  /** Registered tool names and the definition each was registered with. */
  const registered = new Map<string, string>();

  function register(definition: Definition): void {
    pi.registerTool({
      name: definition.name,
      label: definition.label,
      description: definition.description,
      parameters: definition.parameters as unknown as ToolDefinition["parameters"],
      namespace: definition.namespace,
      ...(definition.annotations ? { annotations: definition.annotations } : {}),
      ...(definition.promptGuidelines ? { promptGuidelines: definition.promptGuidelines } : {}),
      defaultActive: false,
      async execute(_id, params, signal) {
        const response = await bridge("/daisy-bloom/mcp/call", { method: "POST", body: JSON.stringify({ name: definition.name, input: params }), signal });
        if (!response.ok) throw new Error(`Daisy Bloom's bridge refused the ${definition.namespace.name} call (HTTP ${response.status}).`);
        const reply = (await response.json()) as Reply;
        return { content: reply.content, details: undefined, isError: reply.isError };
      },
    });
  }

  const sync = (retry: boolean) => async () => {
    // An unreachable bridge means no catalog tools.
    const definitions = await bridge(`/daisy-bloom/mcp/tools${retry ? "?retry=1" : ""}`)
      .then(async (response) => response.ok ? ((await response.json()) as { tools: Definition[] }).tools : [])
      .catch(() => []);
    for (const definition of definitions) {
      const signature = JSON.stringify(definition);
      if (registered.get(definition.name) === signature) continue;
      register(definition);
      registered.set(definition.name, signature);
    }
    const active = pi.getActiveTools();
    const next = [...active.filter((name) => !registered.has(name)), ...definitions.map((definition) => definition.name)];
    if (next.length !== active.length || next.some((name) => !active.includes(name))) pi.setActiveTools(next);
  };
  pi.on("before_agent_start", sync(true));
  pi.on("turn_start", sync(false));
}

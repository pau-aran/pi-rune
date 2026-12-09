import type { RpcResponse, RpcSessionState } from "@earendil-works/pi-coding-agent";
import type { components } from "../opencode-api";
import { mapPiIntegration, type PiIntegration, type PiProvider } from "./provider/catalog";

type Schemas = components["schemas"];

export type PiModel = NonNullable<RpcSessionState["model"]>;
export type PiThinkingLevel = RpcSessionState["thinkingLevel"];
export type PiSlashCommand = Extract<RpcResponse, { command: "get_commands"; success: true }>["data"]["commands"][number];

export type ProviderInfo = Schemas["Provider.Info"];
export type ModelInfo = Schemas["Model.Info"];
export type ModelRef = Schemas["Model.Ref"];
export type AgentInfo = Schemas["Agent.Info"];
export type CommandInfo = Schemas["Command.Info"];
export type SkillInfo = Schemas["Skill.Info"];

export type PiCatalogRaw = {
  state: Pick<RpcSessionState, "model" | "thinkingLevel">;
  models: readonly PiModel[];
  providers?: readonly PiProvider[];
  thinkingLevels?: readonly PiThinkingLevel[];
  /** Pi's scoped models (`enabledModels` or `--models`) as `provider/id`; empty when Pi scopes none. */
  scopedModels?: readonly string[];
  commands: readonly PiSlashCommand[];
};

export type CatalogSnapshot = {
  providers: ProviderInfo[];
  integrations: PiIntegration[];
  models: ModelInfo[];
  defaultModel: ModelInfo | null;
  agent: AgentInfo;
  commands: CommandInfo[];
  /** Where each command in `commands` comes from, by name; `/api/command` serves only `commands`. */
  commandSources: Record<string, PiSlashCommand["source"]>;
  skills: SkillInfo[];
};

const THINKING_LEVELS: readonly PiThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

const THINKING_LEVEL_SET = new Set<string>(THINKING_LEVELS);

// Rune lists a model with no release date (0) by default, and hides one released over six months
// ago until a search or Settings › Models shows it (crates/session-view/src/pickers/mod.rs
// `shown_models`, after packages/app/src/providers/models.tsx `visible`). Daisy Bloom: models outside
// Pi's scope get this oldest date so Pi's scoped models are the picker's defaults; Rune's own
// Manage models switches still win, as they do over the server's defaults.
const OUT_OF_SCOPE_RELEASE = 1;

const PROVIDER_NAMES: Record<string, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  google: "Google",
  openrouter: "OpenRouter",
  xai: "xAI",
  groq: "Groq",
  mistral: "Mistral",
  deepseek: "DeepSeek",
  "amazon-bedrock": "Amazon Bedrock",
  "google-vertex": "Google Vertex",
  "github-copilot": "GitHub Copilot",
  lmstudio: "LM Studio",
  ollama: "Ollama",
};

/** Whether a string is a valid Pi thinking level. */
export function isThinkingLevel(value: string): value is PiThinkingLevel {
  return THINKING_LEVEL_SET.has(value);
}

/**
 * Pi's supported thinking levels for a model, matching `get_available_thinking_levels`.
 * Standard levels through `high` default on unless mapped to `null`; `xhigh` and `max` are opt-in.
 */
export function supportedThinkingLevels(model: PiModel): readonly PiThinkingLevel[] {
  if (!model.reasoning) return ["off"];
  const map = model.thinkingLevelMap;
  return THINKING_LEVELS.filter((level) => {
    const mapped = map?.[level];
    if (mapped === null) return false;
    if (level === "xhigh" || level === "max") return mapped !== undefined;
    return true;
  });
}

/**
 * Map one Pi model to OpenCode's `Model.Info`, using live thinking levels when provided.
 * A model outside Pi's scope is hidden from Rune's picker by default.
 */
export function mapPiModel(model: PiModel, liveLevels?: readonly PiThinkingLevel[], outOfScope = false): ModelInfo {
  const levels = liveLevels ?? supportedThinkingLevels(model);
  const variants = !model.reasoning || (levels.length === 1 && levels[0] === "off")
    ? []
    : levels.map((level) => ({ id: level, settings: { reasoningEffort: level } }));

  const cost: ModelInfo["cost"] = [{
    input: model.cost.input,
    output: model.cost.output,
    cache: { read: model.cost.cacheRead, write: model.cost.cacheWrite },
  }];
  for (const tier of model.cost.tiers ?? []) {
    cost.push({
      tier: { type: "context", size: tier.inputTokensAbove },
      input: tier.input,
      output: tier.output,
      cache: { read: tier.cacheRead, write: tier.cacheWrite },
    });
  }

  return {
    id: model.id,
    modelID: model.id,
    providerID: model.provider,
    type: model.type ?? "chat",
    name: model.name || model.id,
    capabilities: {
      tools: true,
      input: [...model.input],
      output: ["text"],
    },
    variants,
    // `released: 0` tells Rune the release date is unknown so it does not hide models by age.
    time: { released: outOfScope ? OUT_OF_SCOPE_RELEASE : 0 },
    cost,
    status: "active",
    enabled: true,
    limit: {
      context: model.contextWindow,
      output: model.maxTokens,
    },
  };
}

/** Map connected providers only: Rune treats every `/api/provider` row as connected. */
export function mapPiProviders(models: readonly PiModel[], integrations: readonly PiIntegration[]): ProviderInfo[] {
  const connected = new Set(models.map(model => model.provider));
  const names = new Map(integrations.map(integration => [integration.id, integration.name]));
  for (const integration of integrations) {
    if (integration.connections.length) connected.add(integration.id);
  }
  return [...connected].map(id => ({
    id,
    name: names.get(id) ?? PROVIDER_NAMES[id] ?? id,
    ...(names.has(id) ? { integrationID: id } : {}),
    activation: "enabled",
    package: "pi",
  }));
}

/** Build the single `pi` agent entry, carrying Pi's active model and thinking level when available. */
export function mapPiAgent(defaultModel: ModelInfo | null, defaultThinkingLevel?: PiThinkingLevel): AgentInfo {
  let modelRef: ModelRef | undefined;
  if (defaultModel) {
    const hasVariant = defaultThinkingLevel !== undefined
      && defaultModel.variants.some((v) => v.id === defaultThinkingLevel);
    modelRef = {
      id: defaultModel.id,
      providerID: defaultModel.providerID,
      ...(hasVariant ? { variant: defaultThinkingLevel } : {}),
    };
  }
  return {
    id: "pi",
    name: "Pi",
    description: "Pi coding agent",
    mode: "primary",
    hidden: false,
    ...(modelRef ? { model: modelRef } : {}),
    request: { settings: {}, headers: {}, body: {} },
    permissions: [],
  };
}

/** Map all Pi slash-invocable commands (extensions, prompt templates, and skills) for `/api/command`. */
export function mapPiCommands(commands: readonly PiSlashCommand[]): CommandInfo[] {
  return commands.map((command) => {
    const description = command.description?.trim();
    return {
      name: command.name,
      ...(description ? { description } : {}),
    };
  });
}

/** Map Pi skill commands (`source === "skill"`) to OpenCode `Skill.Info` entries for `/api/skill`. */
export function mapPiSkills(commands: readonly PiSlashCommand[]): SkillInfo[] {
  const skills: SkillInfo[] = [];
  for (const command of commands) {
    if (command.source !== "skill") continue;
    const name = command.name.startsWith("skill:") ? command.name.slice("skill:".length) : command.name;
    const description = command.description?.trim();
    skills.push({
      id: name,
      name,
      ...(description ? { description } : {}),
      path: command.sourceInfo.path,
      content: "",
    });
  }
  return skills;
}

/** Assemble the full OpenCode catalog snapshot from one Pi RPC probe. */
export function buildCatalogSnapshot(raw: PiCatalogRaw): CatalogSnapshot {
  const active = raw.state.model;
  const scope = new Set(raw.scopedModels);
  const models = raw.models.map((model) => {
    const isActive = active !== undefined && model.provider === active.provider && model.id === active.id;
    const outOfScope = scope.size > 0 && !isActive && !scope.has(`${model.provider}/${model.id}`);
    return mapPiModel(model, isActive ? raw.thinkingLevels : undefined, outOfScope);
  });

  let defaultModel: ModelInfo | null = null;
  if (active) {
    defaultModel = models.find((m) => m.providerID === active.provider && m.id === active.id)
      ?? mapPiModel(active, raw.thinkingLevels);
  }

  const integrations = (raw.providers ?? []).map(mapPiIntegration);
  return {
    providers: mapPiProviders(raw.models, integrations),
    integrations,
    models,
    defaultModel,
    agent: mapPiAgent(defaultModel, raw.state.thinkingLevel),
    commands: mapPiCommands(raw.commands),
    commandSources: Object.fromEntries(raw.commands.map(command => [command.name, command.source])),
    skills: mapPiSkills(raw.commands),
  };
}

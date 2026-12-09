import { describe, expect, test } from "bun:test";
import {
  buildCatalogSnapshot,
  isThinkingLevel,
  mapPiModel,
  supportedThinkingLevels,
  type PiModel,
  type PiSlashCommand,
} from "./map";

function makeModel(overrides: Partial<PiModel> = {}): PiModel {
  return {
    id: "claude-sonnet-4-6",
    name: "Claude Sonnet 4.6",
    api: "anthropic-messages",
    provider: "anthropic",
    baseUrl: "https://api.anthropic.com",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    contextWindow: 200_000,
    maxTokens: 64_000,
    ...overrides,
  };
}

describe("catalog mapping", () => {
  test("maps reasoning models, thinkingLevelMap overrides, and non-reasoning models to OpenCode variants", () => {
    const standard = mapPiModel(makeModel());
    expect(standard).toEqual({
      id: "claude-sonnet-4-6",
      modelID: "claude-sonnet-4-6",
      providerID: "anthropic",
      type: "chat",
      name: "Claude Sonnet 4.6",
      capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
      variants: [
        { id: "off", settings: { reasoningEffort: "off" } },
        { id: "minimal", settings: { reasoningEffort: "minimal" } },
        { id: "low", settings: { reasoningEffort: "low" } },
        { id: "medium", settings: { reasoningEffort: "medium" } },
        { id: "high", settings: { reasoningEffort: "high" } },
      ],
      time: { released: 0 },
      cost: [{ input: 3, output: 15, cache: { read: 0.3, write: 3.75 } }],
      status: "active",
      enabled: true,
      limit: { context: 200_000, output: 64_000 },
    });

    const adaptive = mapPiModel(makeModel({
      id: "claude-opus-5-5",
      name: "Claude Opus 5.5",
      thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
    }));
    expect(adaptive.variants.map((v) => v.id)).toEqual(["low", "medium", "high", "xhigh", "max"]);

    const plain = mapPiModel(makeModel({
      id: "gpt-4.1",
      name: "GPT-4.1",
      provider: "openai",
      reasoning: false,
      input: ["text"],
    }));
    expect(supportedThinkingLevels(makeModel({ reasoning: false }))).toEqual(["off"]);
    expect(plain.variants).toEqual([]);
  });

  test("maps tiered costs and falls back to model id when name is empty", () => {
    const mapped = mapPiModel(makeModel({
      id: "custom-model",
      name: "",
      cost: {
        input: 2,
        output: 8,
        cacheRead: 0.2,
        cacheWrite: 2.5,
        tiers: [{ inputTokensAbove: 200_000, input: 4, output: 16, cacheRead: 0.4, cacheWrite: 5 }],
      },
    }));
    expect(mapped.name).toBe("custom-model");
    expect(mapped.cost).toEqual([
      { input: 2, output: 8, cache: { read: 0.2, write: 2.5 } },
      { tier: { type: "context", size: 200_000 }, input: 4, output: 16, cache: { read: 0.4, write: 5 } },
    ]);
  });

  test("assembles providers, default model, single pi agent, commands, and skills", () => {
    const models: PiModel[] = [
      makeModel({ id: "claude-opus-5-5", name: "Claude Opus 5.5", provider: "anthropic" }),
      makeModel({ id: "gpt-4.1", name: "GPT-4.1", provider: "openai", reasoning: false }),
      makeModel({ id: "gemini-4-neon", name: "Gemini 4 Neon", provider: "antigravity-acp" }),
    ];
    const commands: PiSlashCommand[] = [
      {
        name: "worktrees",
        description: "Manage Git worktrees\n",
        source: "extension",
        sourceInfo: { path: "/ext/worktrees.ts", source: "auto", scope: "user", origin: "top-level" },
      },
      {
        name: "fix-tests",
        description: "Fix failing tests",
        source: "prompt",
        sourceInfo: { path: "/proj/.pi/prompts/fix-tests.md", source: "local", scope: "project", origin: "top-level" },
      },
      {
        name: "skill:tdd",
        description: "Test-driven development\n",
        source: "skill",
        sourceInfo: { path: "/home/u/.agents/skills/tdd/SKILL.md", source: "auto", scope: "user", origin: "top-level" },
      },
    ];

    const snapshot = buildCatalogSnapshot({
      state: { model: models[0], thinkingLevel: "high" },
      models,
      providers: [
        { id: "anthropic", name: "Anthropic", key: true, oauth: true, connection: { type: "stored", method: "key" } },
        { id: "openai", name: "OpenAI", key: true, oauth: true, connection: { type: "environment", name: "OPENAI_API_KEY" } },
        { id: "openai-codex", name: "Codex", key: false, oauth: true, connection: { type: "unmanaged" } },
      ],
      thinkingLevels: ["low", "medium", "high", "max"],
      commands,
    });

    expect(snapshot.providers).toEqual([
      { id: "anthropic", name: "Anthropic", integrationID: "anthropic", activation: "enabled", package: "pi" },
      { id: "openai", name: "OpenAI", integrationID: "openai", activation: "enabled", package: "pi" },
      { id: "antigravity-acp", name: "antigravity-acp", activation: "enabled", package: "pi" },
    ]);
    expect(snapshot.integrations).toMatchObject([
      { id: "anthropic", methods: [{ type: "key" }, { type: "oauth" }], connections: [{ type: "credential", id: "anthropic", method: "key" }] },
      { id: "openai", connections: [{ type: "env", name: "OPENAI_API_KEY" }] },
      { id: "openai-codex", methods: [{ type: "oauth" }], connections: [] },
    ]);

    expect(snapshot.defaultModel?.id).toBe("claude-opus-5-5");
    // Active model prefers live get_available_thinking_levels from Pi RPC.
    expect(snapshot.defaultModel?.variants.map((v) => v.id)).toEqual(["low", "medium", "high", "max"]);

    expect(snapshot.agent).toEqual({
      id: "pi",
      name: "Pi",
      description: "Pi coding agent",
      mode: "primary",
      hidden: false,
      model: { id: "claude-opus-5-5", providerID: "anthropic", variant: "high" },
      request: { settings: {}, headers: {}, body: {} },
      permissions: [],
    });

    expect(snapshot.commands).toEqual([
      { name: "worktrees", description: "Manage Git worktrees" },
      { name: "fix-tests", description: "Fix failing tests" },
      { name: "skill:tdd", description: "Test-driven development" },
    ]);
    expect(snapshot.commandSources).toEqual({ worktrees: "extension", "fix-tests": "prompt", "skill:tdd": "skill" });

    expect(snapshot.skills).toEqual([
      {
        id: "tdd",
        name: "tdd",
        description: "Test-driven development",
        path: "/home/u/.agents/skills/tdd/SKILL.md",
        content: "",
      },
    ]);
  });

  test("omits default model and agent.model when Pi has no active model", () => {
    const snapshot = buildCatalogSnapshot({
      state: { model: undefined, thinkingLevel: "off" },
      models: [],
      commands: [],
    });
    expect(snapshot.defaultModel).toBeNull();
    expect(snapshot.providers).toEqual([]);
    expect(snapshot.agent.model).toBeUndefined();
  });

  test("validates Pi thinking level strings", () => {
    expect(isThinkingLevel("xhigh")).toBe(true);
    expect(isThinkingLevel("max")).toBe(true);
    expect(isThinkingLevel("off")).toBe(true);
    expect(isThinkingLevel("turbo")).toBe(false);
  });

  test("dates models outside Pi's scope so Rune hides them by default, keeping the active model listed", () => {
    const scoped = makeModel({ provider: "openai", id: "gpt-6.2-sol", name: "GPT 6.2" });
    const active = makeModel({ provider: "anthropic", id: "claude-opus-5-5", name: "Claude Opus 5.5" });
    const other = makeModel({ provider: "anthropic", id: "claude-haiku-5-5", name: "Claude Haiku 5.5" });
    const raw = { state: { model: active, thinkingLevel: "medium" as const }, models: [scoped, active, other], commands: [] };
    const released = (scopedModels?: string[]) =>
      buildCatalogSnapshot({ ...raw, scopedModels }).models.map(model => [`${model.providerID}/${model.id}`, model.time.released]);

    expect(released(["openai/gpt-6.2-sol"])).toEqual([
      ["openai/gpt-6.2-sol", 0],
      ["anthropic/claude-opus-5-5", 0],
      ["anthropic/claude-haiku-5-5", 1],
    ]);
    // Without a scope, Pi offers every model, and so does Rune.
    expect(released([]).map(([, date]) => date)).toEqual([0, 0, 0]);
    expect(released().map(([, date]) => date)).toEqual([0, 0, 0]);
  });
});

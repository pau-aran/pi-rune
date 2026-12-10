import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { RpcCommand } from "@earendil-works/pi-coding-agent";
import { buildCatalogSnapshot, type PiModel, type PiSlashCommand } from "../catalog/map";
import { CatalogStore } from "../catalog/store";
import { EventBus } from "../events";
import { PiPoolClosedError, PiProcessPool, PiRpcCommandError } from "../pi/index";
import { piBuiltinCommands } from "../pi-commands";
import { createCatalogRoutes, type CatalogRoute, type CatalogSessionPool } from "./catalog";

const fixtureModels: PiModel[] = [
  {
    id: "claude-opus-5-5",
    name: "Claude Opus 5.5",
    api: "anthropic-messages",
    provider: "anthropic",
    baseUrl: "https://api.anthropic.com",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
    contextWindow: 1_000_000,
    maxTokens: 128_000,
    thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
  },
  {
    id: "gpt-4.1",
    name: "GPT-4.1",
    api: "openai-responses",
    provider: "openai",
    baseUrl: "https://api.openai.com/v1",
    reasoning: false,
    input: ["text", "image"],
    cost: { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 0 },
    contextWindow: 1_000_000,
    maxTokens: 32_768,
  },
];

const fixtureCommands: PiSlashCommand[] = [
  {
    name: "worktrees",
    description: "Manage Git worktrees",
    source: "extension",
    sourceInfo: { path: "/ext/worktrees.ts", source: "auto", scope: "user", origin: "top-level" },
  },
  {
    name: "skill:tdd",
    description: "Test-driven development",
    source: "skill",
    sourceInfo: { path: "/skills/tdd/SKILL.md", source: "auto", scope: "user", origin: "top-level" },
  },
];

const fixtureSnapshot = buildCatalogSnapshot({
  state: { model: fixtureModels[0], thinkingLevel: "medium" },
  models: fixtureModels,
  thinkingLevels: ["low", "medium", "high", "xhigh", "max"],
  commands: fixtureCommands,
});

function dispatch(routes: CatalogRoute[], method: string, path: string, body?: unknown): Promise<Response> {
  const url = new URL(path, "http://127.0.0.1:4312");
  const route = routes.find((r) => r.method === method && r.pattern.test(url));
  if (!route) throw new Error(`No route matched ${method} ${path}`);
  const init: RequestInit = body === undefined
    ? { method }
    : { method, headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) };
  return Promise.resolve(route.handle(new Request(url.toString(), init)));
}

async function readNextEvent(
  reader: { read(): Promise<{ done: boolean; value?: string }> },
): Promise<Record<string, unknown>> {
  let buf = "";
  while (!buf.includes("\n\n")) {
    const chunk = await reader.read();
    if (chunk.done) throw new Error("SSE stream ended");
    buf += chunk.value ?? "";
  }
  const frame = buf.slice(0, buf.indexOf("\n\n"));
  return JSON.parse(frame.slice(6));
}

describe("catalog routes", () => {
  test("serves provider, model, default model, agent, command, and skill routes with location envelopes", async () => {
    const probedDirs: string[] = [];
    const catalog = new CatalogStore({
      probe: async (cwd) => {
        probedDirs.push(cwd);
        return fixtureSnapshot;
      },
    });
    const routes = createCatalogRoutes({ events: new EventBus(), catalog });
    const dir = resolve("/tmp/example-project");
    const q = `?location[directory]=${encodeURIComponent(dir)}`;

    const providerRes = await dispatch(routes, "GET", `/api/provider${q}`);
    expect(providerRes.status).toBe(200);
    expect(await providerRes.json()).toEqual({ location: { directory: dir }, data: fixtureSnapshot.providers });

    const modelRes = await dispatch(routes, "GET", "/api/model");
    expect(modelRes.status).toBe(200);
    expect(await modelRes.json()).toEqual({ location: { directory: process.cwd() }, data: fixtureSnapshot.models });

    const defaultRes = await dispatch(routes, "GET", `/api/model/default${q}`);
    expect(defaultRes.status).toBe(200);
    expect(await defaultRes.json()).toEqual({ location: { directory: dir }, data: fixtureSnapshot.defaultModel });

    const agentRes = await dispatch(routes, "GET", `/api/agent${q}`);
    expect(agentRes.status).toBe(200);
    expect(await agentRes.json()).toEqual({ location: { directory: dir }, data: [fixtureSnapshot.agent] });

    const commandRes = await dispatch(routes, "GET", `/api/command${q}`);
    expect(commandRes.status).toBe(200);
    // `/skill <name>` stands in for Pi's `/skill:<name>`; each command's `source` stays inside the bridge.
    expect(await commandRes.json()).toEqual({
      location: { directory: dir },
      data: [
        { name: "worktrees", description: "Manage Git worktrees" },
        { name: "skill:tdd", description: "Test-driven development" },
        { name: "skill", description: "Run a Pi skill: /skill <name> [arguments]" },
        ...piBuiltinCommands(fixtureSnapshot.commands),
      ],
    });
    expect(fixtureSnapshot.commandSources).toEqual({ worktrees: "extension", "skill:tdd": "skill" });

    const skillRes = await dispatch(routes, "GET", `/api/skill${q}`);
    expect(skillRes.status).toBe(200);
    expect(await skillRes.json()).toEqual({ location: { directory: dir }, data: fixtureSnapshot.skills });

    expect(probedDirs).toEqual([dir, process.cwd()]);
  });

  test("accepts the switch to Pi's one agent and refuses any other", async () => {
    const routes = createCatalogRoutes({ events: new EventBus(), catalog: new CatalogStore({ probe: async () => fixtureSnapshot }) });
    expect((await dispatch(routes, "POST", "/api/session/ses_agent/agent", { agent: "pi" })).status).toBe(204);
    const other = await dispatch(routes, "POST", "/api/session/ses_agent/agent", { agent: "build" });
    expect(other.status).toBe(400);
    expect(await other.json()).toEqual({ _tag: "InvalidRequestError", message: "Pi has one agent: pi" });
  });

  test("switches model and thinking level on Pi and emits durable session.model.selected", async () => {
    const events = new EventBus();
    const reader = events.stream().body!.pipeThrough(new TextDecoderStream()).getReader();
    expect((await readNextEvent(reader)).type).toBe("server.connected");

    const sent: RpcCommand[] = [];
    const acquired: Array<[string, string]> = [];
    const pool: CatalogSessionPool = {
      acquire: async (sessionId, cwd) => {
        acquired.push([sessionId, cwd]);
        return {
          request: async (command) => {
            sent.push(command);
            return { type: "response", command: command.type, success: true } as never;
          },
        };
      },
      sessions: { list: async () => [] },
    };

    const routes = createCatalogRoutes({
      events,
      catalog: new CatalogStore({ probe: async () => fixtureSnapshot }),
      pool,
      resolveSessionCwd: (id) => (id === "ses_abc" ? "/tmp/proj" : undefined),
    });

    const res = await dispatch(routes, "POST", "/api/session/ses_abc/model", {
      model: { id: "claude-opus-5-5", providerID: "anthropic", variant: "high" },
    });
    expect(res.status).toBe(204);
    expect(acquired).toEqual([["ses_abc", "/tmp/proj"]]);
    expect(sent).toEqual([
      { type: "set_model", provider: "anthropic", modelId: "claude-opus-5-5" },
      { type: "set_thinking_level", level: "high" },
    ]);

    const event = await readNextEvent(reader);
    expect(event).toMatchObject({
      type: "session.model.selected",
      data: {
        sessionID: "ses_abc",
        model: { id: "claude-opus-5-5", providerID: "anthropic", variant: "high" },
      },
      durable: { aggregateID: "ses_abc", seq: 1, version: 1 },
    });
    expect(event.location).toBeUndefined();

    // Omitting variant (or sending "default") only calls set_model and omits variant from the event.
    sent.length = 0;
    const defaultRes = await dispatch(routes, "POST", "/api/session/ses_abc/model", {
      model: { id: "gpt-4.1", providerID: "openai", variant: "default" },
    });
    expect(defaultRes.status).toBe(204);
    expect(sent).toEqual([{ type: "set_model", provider: "openai", modelId: "gpt-4.1" }]);
    const secondEvent = await readNextEvent(reader);
    expect(secondEvent).toMatchObject({
      type: "session.model.selected",
      data: {
        sessionID: "ses_abc",
        model: { id: "gpt-4.1", providerID: "openai" },
      },
      durable: { aggregateID: "ses_abc", seq: 2, version: 1 },
    });

    await reader.cancel();
  });

  test("returns typed 400, 404, and 503 errors for invalid model switches and pool failures", async () => {
    const events = new EventBus();
    const pool: CatalogSessionPool = {
      acquire: async (sessionId) => {
        if (sessionId === "ses_full") throw new PiPoolClosedError();
        return {
          request: async () => {
            throw new PiRpcCommandError("set_model", "Model not found: nope/missing");
          },
        };
      },
      sessions: { list: async () => [] },
    };

    const routes = createCatalogRoutes({
      events,
      catalog: new CatalogStore({ probe: async () => fixtureSnapshot }),
      pool,
      resolveSessionCwd: (id) => (id === "ses_ok" || id === "ses_full" ? "/tmp/proj" : undefined),
    });

    const badJson = await dispatch(routes, "POST", "/api/session/ses_ok/model", "{not json");
    expect(badJson.status).toBe(400);
    expect(await badJson.json()).toMatchObject({ _tag: "InvalidRequestError" });

    const badVariant = await dispatch(routes, "POST", "/api/session/ses_ok/model", {
      model: { id: "claude-opus-5-5", providerID: "anthropic", variant: "turbo" },
    });
    expect(badVariant.status).toBe(400);
    expect(await badVariant.json()).toMatchObject({ _tag: "InvalidRequestError" });

    const missingSession = await dispatch(routes, "POST", "/api/session/ses_missing/model", {
      model: { id: "claude-opus-5-5", providerID: "anthropic" },
    });
    expect(missingSession.status).toBe(404);
    expect(await missingSession.json()).toMatchObject({ _tag: "SessionNotFoundError", sessionID: "ses_missing" });

    const missingModel = await dispatch(routes, "POST", "/api/session/ses_ok/model", {
      model: { id: "missing", providerID: "nope" },
    });
    expect(missingModel.status).toBe(400);
    expect(await missingModel.json()).toMatchObject({ _tag: "InvalidRequestError", message: "Model not found: nope/missing" });

    const poolClosed = await dispatch(routes, "POST", "/api/session/ses_full/model", {
      model: { id: "claude-opus-5-5", providerID: "anthropic" },
    });
    expect(poolClosed.status).toBe(503);
    expect(await poolClosed.json()).toMatchObject({ _tag: "ServiceUnavailableError" });
  });

  test("switches model and thinking level on a real pooled Pi session", async () => {
    const sessionDir = await mkdtemp(join(tmpdir(), "daisy-bloom-catalog-test-"));
    const env = { ...process.env, PI_CODING_AGENT_DIR: sessionDir, ANTHROPIC_API_KEY: "fixture-key" };
    const rpcOptions = { env, args: ["--offline"] };
    const pool = new PiProcessPool({ sessionDir, ...rpcOptions });
    const events = new EventBus();
    const catalog = new CatalogStore({ rpc: rpcOptions });
    try {
      const snapshot = await catalog.get(sessionDir);
      const target = snapshot.models.find(model => model.providerID === "anthropic" && model.variants.length >= 2);
      const chosenVariant = target?.variants.at(-1)?.id;
      if (!target || !chosenVariant) throw new Error("Expected a reasoning model from the isolated Anthropic catalog");

      const routes = createCatalogRoutes({
        events,
        catalog,
        pool,
        resolveSessionCwd: () => sessionDir,
      });

      const res = await dispatch(routes, "POST", "/api/session/ses_real_switch/model", {
        model: { id: target.id, providerID: target.providerID, variant: chosenVariant },
      });
      expect(res.status).toBe(204);

      const rpc = await pool.acquire("ses_real_switch", sessionDir);
      const { data: state } = await rpc.request({ type: "get_state" });
      expect(state.model?.provider).toBe(target.providerID);
      expect(state.model?.id).toBe(target.id);
      expect(String(state.thinkingLevel)).toBe(chosenVariant);
    } finally {
      await pool.close();
      await rm(sessionDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }, 60_000);
});

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { components } from "./opencode-api";
import { startBridgeServer } from "./server";

type SessionInfo = components["schemas"]["Session.Info"];

type CapturedHttp = {
  kind: "http";
  method: string;
  path: string;
  query?: Record<string, string>;
  reqBody?: unknown;
  status: number;
  contentType?: string | null;
  resBody?: unknown;
};

type CapturedSse = {
  kind: "sse";
  frame?: Record<string, unknown>;
};

type CapturedLine = CapturedHttp | CapturedSse | { kind: string };

type DiffKind = "status" | "missing-key" | "extra-key" | "type" | "empty-array" | "missing-variant";

type Diff = {
  endpoint: string;
  kind: DiffKind;
  path: string;
  detail: string;
};

type DeliberateDifference = {
  endpoint: string;
  kind: DiffKind;
  path: string;
  reason: string;
};

// Every intentional status or shape divergence between the bridge and the OpenCode recordings
// in contract/capture/*.jsonl, grounded in contract/boot-requests.md, docs/translation.md, and PLAN.md.
const DELIBERATE_DIFFERENCES: readonly DeliberateDifference[] = [
  // Declined / empty OpenCode features (contract/boot-requests.md)
  {
    endpoint: "GET /api/config",
    kind: "empty-array",
    path: "$",
    reason: "Pi manages its own config files; bridge serves [] until a terminal shell is picked (src/routes/workspace.ts, contract/boot-requests.md).",
  },
  {
    endpoint: "GET /api/experimental/automation",
    kind: "status",
    path: "$",
    reason: "Untagged 501 makes Rune's is_automation_endpoint_unsupported stop the 30 s poll (contract/boot-requests.md).",
  },
  {
    endpoint: "GET /api/experimental/job",
    kind: "status",
    path: "$",
    reason: "Untagged 501 makes Rune's is_job_endpoint_unsupported cache JobLoadPhase::Unsupported (contract/boot-requests.md).",
  },
  {
    endpoint: "GET /api/integration",
    kind: "extra-key",
    path: "$.data[].metadata",
    reason: "The MCP catalog's integrations and their connect forms replace OpenCode's (src/mcp/providers.ts, contract/boot-requests.md).",
  },
  {
    endpoint: "GET /api/integration",
    kind: "extra-key",
    path: "$.data[].methods[type=key].form[type=string].description",
    reason: "The MCP catalog's integrations and their connect forms replace OpenCode's (src/mcp/providers.ts, contract/boot-requests.md).",
  },
  {
    endpoint: "GET /api/integration",
    kind: "extra-key",
    path: "$.data[].methods[type=key].form[type=string].format",
    reason: "The MCP catalog's integrations and their connect forms replace OpenCode's (src/mcp/providers.ts, contract/boot-requests.md).",
  },
  {
    endpoint: "GET /api/integration",
    kind: "missing-key",
    path: "$.data[].methods[type=external].form[type=string].minLength",
    reason: "The MCP catalog's integrations and their connect forms replace OpenCode's (src/mcp/providers.ts, contract/boot-requests.md).",
  },
  {
    endpoint: "GET /api/integration",
    kind: "missing-key",
    path: "$.data[].methods[type=external].form[type=string].pattern",
    reason: "The MCP catalog's integrations and their connect forms replace OpenCode's (src/mcp/providers.ts, contract/boot-requests.md).",
  },
  {
    endpoint: "GET /api/integration",
    kind: "missing-key",
    path: "$.data[].methods[type=external].form[type=string].options",
    reason: "The MCP catalog's integrations and their connect forms replace OpenCode's (src/mcp/providers.ts, contract/boot-requests.md).",
  },
  {
    endpoint: "GET /api/integration",
    kind: "missing-key",
    path: "$.data[].methods[type=external].form[type=string].custom",
    reason: "The MCP catalog's integrations and their connect forms replace OpenCode's (src/mcp/providers.ts, contract/boot-requests.md).",
  },
  {
    endpoint: "GET /api/integration",
    kind: "missing-variant",
    path: "$.data[].methods[type=env]",
    reason: "The MCP catalog's integrations and their connect forms replace OpenCode's (src/mcp/providers.ts, contract/boot-requests.md).",
  },
  {
    endpoint: "GET /api/plugin",
    kind: "empty-array",
    path: "$.data",
    reason: "Empty list hides OpenCode plugin update controls and keeps Extensions popover ready (contract/boot-requests.md).",
  },
  {
    endpoint: "POST /api/rpc/experimental.browser/state",
    kind: "status",
    path: "$",
    reason: "The replay skips the held attach, so a state for that connection answers 400 unavailable instead of 200 (src/browser/routes.ts).",
  },

  // Catalog projections (src/catalog/map.ts, PLAN.md §2)
  {
    endpoint: "GET /api/agent",
    kind: "extra-key",
    path: "$.data[].model.variant",
    reason: "Pi's active thinking level is projected as optional Model.Ref.variant; oracle's default build agent had no variant set.",
  },
  {
    endpoint: "GET /api/agent",
    kind: "empty-array",
    path: "$.data[].permissions",
    reason: "Pi has no built-in permission rules; agent.permissions is empty (PLAN.md §2).",
  },
  {
    endpoint: "GET /api/model",
    kind: "missing-key",
    path: "$.data[].package",
    reason: "Optional OpenCode AI-SDK package name; Pi owns model transport internally (src/catalog/map.ts).",
  },
  {
    endpoint: "GET /api/model",
    kind: "missing-key",
    path: "$.data[].settings",
    reason: "Optional provider settings (apiKey/baseURL); Pi owns credentials and never exposes them (src/catalog/map.ts).",
  },
  {
    endpoint: "GET /api/provider",
    kind: "missing-key",
    path: "$.data[].settings",
    reason: "Optional provider settings (apiKey/baseURL); Pi owns credentials and never exposes them (src/catalog/map.ts).",
  },

  // Session & transcript projections (docs/translation.md, PLAN.md §2)
  {
    endpoint: "GET /api/session/{sesID}",
    kind: "missing-key",
    path: "$.data.permissions",
    reason: "Pi has no session permission rules; optional permissions field is omitted (PLAN.md §2).",
  },
  {
    endpoint: "GET /api/session/{sesID}/message",
    kind: "missing-variant",
    path: "$.data[type=model-switched]",
    reason: "Pi model_change entries produce no standalone transcript items (docs/translation.md).",
  },
  {
    endpoint: "GET /api/session/{sesID}/message",
    kind: "missing-key",
    path: "$.data[type=assistant].snapshot",
    reason: "Pi has no git file snapshots for revert/take-back; snapshot is never fabricated (PLAN.md §2, docs/translation.md).",
  },
  {
    endpoint: "GET /api/session/{sesID}/message",
    kind: "missing-key",
    path: "$.data[type=assistant].content[type=reasoning].native",
    reason: "Provider-native thinking signatures/fields are not forwarded (docs/translation.md).",
  },
  {
    endpoint: "GET /api/session/{sesID}/message",
    kind: "missing-key",
    path: "$.data[type=assistant].content[type=tool].state.metadata",
    reason: "Bridge emits Pi's real tool calls rather than OpenCode Code Mode execute metadata (docs/translation.md).",
  },
  {
    endpoint: "GET /api/session/{sesID}/message",
    kind: "missing-key",
    path: "$.data[type=assistant].content[type=tool].time.ran",
    reason: "Pi JSONL records assistant and toolResult timestamps without a separate tool start timestamp (src/translate/session/history.ts).",
  },

  // Workspace & SSE details
  {
    endpoint: "POST /api/experimental/session/{sesID}/terminal",
    kind: "type",
    path: "$.data.foregroundProcess",
    reason: "Schema allows string|null; bridge populates shell basename immediately on create, whereas oracle had null until snapshot.",
  },
  {
    endpoint: "SSE server.connected",
    kind: "extra-key",
    path: "$.created",
    reason: "Bridge includes created timestamp on server.connected; oracle omits it (contract/endpoints.md, src/events.ts).",
  },
  {
    endpoint: "SSE server.connected",
    kind: "missing-key",
    path: "$.data.stream",
    reason: "Bridge sends data: {} on server.connected without an opaque stream UUID (contract/endpoints.md, src/events.ts).",
  },
];

const CAPTURE_DIR = resolve(import.meta.dir, "..", "contract", "capture");
const FAKE_PI_BIN = resolve(import.meta.dir, "..", "tools", "parity", "fake-pi-rpc.js");

function normalizeRoute(path: string): string {
  return path
    .replace(/\/(ses|msg|prt|pty_persistent|pty|job|wrk)_[A-Za-z0-9]+/g, (_, p: string) => `/{${p}ID}`)
    .replace(/^(\/api\/fs\/read)\/.+$/, "$1/{path}")
    .replace(/\/[0-9a-f]{40}(?=\/|$)/g, "/{projectID}");
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function typeName(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}

function isOpenRecord(endpoint: string, path: string): boolean {
  if (path === "$.data[type=assistant].content[type=tool].state.input") return true;
  if (endpoint === "GET /api/session/active" && path === "$.data") return true;
  return false;
}

function compareObjects(
  recordedList: Record<string, unknown>[],
  actualList: Record<string, unknown>[],
  endpoint: string,
  path: string,
  diffs: Diff[],
): void {
  if (isOpenRecord(endpoint, path)) return;

  const allRecordedKeys = new Set<string>();
  const requiredRecordedKeys = new Set<string>(Object.keys(recordedList[0]!));
  for (const obj of recordedList) {
    for (const k of Object.keys(obj)) allRecordedKeys.add(k);
    for (const k of [...requiredRecordedKeys]) {
      if (!(k in obj)) requiredRecordedKeys.delete(k);
    }
  }

  const allActualKeys = new Set<string>();
  for (const obj of actualList) {
    for (const k of Object.keys(obj)) allActualKeys.add(k);
  }

  for (const k of requiredRecordedKeys) {
    if (!allActualKeys.has(k)) {
      diffs.push({ endpoint, kind: "missing-key", path: `${path}.${k}`, detail: `recorded always had "${k}"` });
    }
  }
  for (const k of allActualKeys) {
    if (!allRecordedKeys.has(k)) {
      const sample = actualList.find((o) => k in o)?.[k];
      diffs.push({ endpoint, kind: "extra-key", path: `${path}.${k}`, detail: `actual added "${k}" (${typeName(sample)})` });
    }
  }
  for (const k of allActualKeys) {
    if (!allRecordedKeys.has(k)) continue;
    const recVals = recordedList.filter((o) => k in o).map((o) => o[k]);
    const actVals = actualList.filter((o) => k in o).map((o) => o[k]);
    compareValueSets(recVals, actVals, endpoint, `${path}.${k}`, diffs);
  }
}

function compareValueSets(
  recVals: unknown[],
  actVals: unknown[],
  endpoint: string,
  path: string,
  diffs: Diff[],
): void {
  const recTypes = new Set(recVals.map(typeName));
  const actTypes = new Set(actVals.map(typeName));
  for (const t of actTypes) {
    if (!recTypes.has(t)) {
      diffs.push({
        endpoint,
        kind: "type",
        path,
        detail: `recorded ${[...recTypes].join("|")}, actual ${t}`,
      });
    }
  }

  const recObjs = recVals.filter(isPlainObject);
  const actObjs = actVals.filter(isPlainObject);
  if (recObjs.length > 0 && actObjs.length > 0) {
    compareObjects(recObjs, actObjs, endpoint, path, diffs);
  }

  const recArrs = recVals.filter(Array.isArray);
  const actArrs = actVals.filter(Array.isArray);
  if (recArrs.length === 0 || actArrs.length === 0) return;

  const recItems = recArrs.flat();
  const actItems = actArrs.flat();
  if (recItems.length === 0) return;
  if (actItems.length === 0) {
    diffs.push({ endpoint, kind: "empty-array", path, detail: `recorded had ${recItems.length} item(s), actual always []` });
    return;
  }

  const recHasType = recItems.every((x) => isPlainObject(x) && typeof x.type === "string");
  const actHasType = actItems.every((x) => isPlainObject(x) && typeof x.type === "string");
  if (recHasType && actHasType) {
    const recByType = new Map<string, Record<string, unknown>[]>();
    for (const item of recItems as Record<string, unknown>[]) {
      const t = String(item.type);
      const list = recByType.get(t) ?? [];
      list.push(item);
      recByType.set(t, list);
    }
    const actByType = new Map<string, Record<string, unknown>[]>();
    for (const item of actItems as Record<string, unknown>[]) {
      const t = String(item.type);
      const list = actByType.get(t) ?? [];
      list.push(item);
      actByType.set(t, list);
    }
    for (const [t, actGroup] of actByType) {
      const recGroup = recByType.get(t);
      if (!recGroup) {
        diffs.push({ endpoint, kind: "extra-key", path: `${path}[type=${t}]`, detail: `unexpected variant "${t}"` });
        continue;
      }
      compareObjects(recGroup, actGroup, endpoint, `${path}[type=${t}]`, diffs);
    }
    for (const t of recByType.keys()) {
      if (!actByType.has(t)) {
        diffs.push({ endpoint, kind: "missing-variant", path: `${path}[type=${t}]`, detail: `recorded variant "${t}" absent` });
      }
    }
    return;
  }

  compareValueSets(recItems, actItems, endpoint, `${path}[]`, diffs);
}

function makeScratchRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "calc.py"), "def add(a, b):\n    return a + b\n");
  writeFileSync(join(dir, "README.md"), "# scratch\n");
  const git = (args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git(["init", "-q"]);
  git(["add", "."]);
  git(["-c", "user.name=parity", "-c", "user.email=parity@example.com", "commit", "-qm", "init"]);
  writeFileSync(join(dir, "calc.py"), "def add(a, b):\n    return a + b\n\ndef sub(a, b):\n    return a - b\n");
}

function seedPiSession(sessionDir: string, sessionId: string, cwd: string): void {
  const ts1 = "2026-12-01T05:00:00.000Z";
  const ts2 = "2026-12-01T05:00:01.000Z";
  const ts3 = "2026-12-01T05:00:02.000Z";
  const ts4 = "2026-12-01T05:00:03.000Z";
  const usage = {
    input: 20, output: 15, reasoning: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 35,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  const lines = [
    { type: "session", version: 3, id: sessionId, timestamp: ts1, cwd },
    {
      type: "message", id: "e0000001", parentId: null, timestamp: ts1,
      message: { role: "user", content: [{ type: "text", text: "Read calc.py and list its functions." }], timestamp: Date.parse(ts1) },
    },
    {
      type: "message", id: "e0000002", parentId: "e0000001", timestamp: ts2,
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Checking calc.py." },
          { type: "text", text: "Reading calc.py." },
          { type: "toolCall", id: "call_seed_1", name: "read", arguments: { path: "calc.py" } },
        ],
        api: "openai-completions", provider: "lmstudio", model: "scripted",
        usage, stopReason: "toolUse", rawStopReason: "tool_use", thinkingLevel: "medium", timestamp: Date.parse(ts2),
      },
    },
    {
      type: "message", id: "e0000003", parentId: "e0000002", timestamp: ts3,
      message: {
        role: "toolResult", toolCallId: "call_seed_1", toolName: "read",
        content: [{ type: "text", text: "def add(a, b):\n    return a + b\n" }], isError: false, timestamp: Date.parse(ts3),
      },
    },
    {
      type: "message", id: "e0000004", parentId: "e0000003", timestamp: ts4,
      message: {
        role: "assistant",
        content: [{ type: "text", text: "calc.py defines add(a, b) and sub(a, b)." }],
        api: "openai-completions", provider: "lmstudio", model: "scripted",
        usage, stopReason: "stop", rawStopReason: "stop", thinkingLevel: "medium", timestamp: Date.parse(ts4),
      },
    },
  ];
  writeFileSync(join(sessionDir, `2026-12-01T05-00-00-000Z_${sessionId}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
}

function rewriteString(s: string, dirs: Map<string, string>, ids: Map<string, string>): string {
  let out = s;
  for (const [from, to] of dirs) out = out.split(from).join(to);
  for (const [from, to] of ids) out = out.split(from).join(to);
  return out;
}

function rewriteValue(v: unknown, dirs: Map<string, string>, ids: Map<string, string>): unknown {
  if (typeof v === "string") return rewriteString(v, dirs, ids);
  if (Array.isArray(v)) return v.map((x) => rewriteValue(x, dirs, ids));
  if (isPlainObject(v)) {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) out[k] = rewriteValue(val, dirs, ids);
    return out;
  }
  return v;
}

async function openSseCollector(origin: string) {
  const controller = new AbortController();
  const res = await fetch(`${origin}/api/event`, {
    headers: { accept: "text/event-stream" },
    signal: controller.signal,
  });
  const events: Record<string, unknown>[] = [];
  const waiters: Array<(ev: Record<string, unknown>) => void> = [];
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const pump = (async () => {
    let buf = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        for (let idx = buf.indexOf("\n\n"); idx >= 0; idx = buf.indexOf("\n\n")) {
          const chunk = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          for (const line of chunk.split("\n")) {
            if (!line.startsWith("data: ")) continue;
            const parsed = JSON.parse(line.slice(6)) as Record<string, unknown>;
            events.push(parsed);
            for (const w of waiters) w(parsed);
          }
        }
      }
    } catch {
      // Closed by AbortController.
    }
  })();

  function waitFor(predicate: (ev: Record<string, unknown>) => boolean, timeoutMs = 4_000): Promise<Record<string, unknown>> {
    const already = events.find(predicate);
    if (already) return Promise.resolve(already);
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        const i = waiters.indexOf(onEvent);
        if (i >= 0) waiters.splice(i, 1);
        reject(new Error("Timed out waiting for SSE event"));
      }, timeoutMs);
      const onEvent = (ev: Record<string, unknown>) => {
        if (!predicate(ev)) return;
        clearTimeout(timer);
        const i = waiters.indexOf(onEvent);
        if (i >= 0) waiters.splice(i, 1);
        resolvePromise(ev);
      };
      waiters.push(onEvent);
    });
  }

  async function close() {
    controller.abort();
    await reader.cancel().catch(() => {});
    await pump;
  }

  return { res, events, waitFor, close };
}

function diffKey(d: Pick<Diff, "endpoint" | "kind" | "path">): string {
  return `${d.endpoint} | ${d.kind} | ${d.path}`;
}

describe("contract capture replay", () => {
  const prevPiBin = process.env.DAISY_BLOOM_PI_BIN;
  const prevSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR;
  let rootDir = "";

  beforeAll(() => {
    rootDir = mkdtempSync(join(tmpdir(), "daisy-bloom-contract-"));
    process.env.DAISY_BLOOM_PI_BIN = FAKE_PI_BIN;
  });

  afterAll(() => {
    if (prevPiBin === undefined) delete process.env.DAISY_BLOOM_PI_BIN;
    else process.env.DAISY_BLOOM_PI_BIN = prevPiBin;
    if (prevSessionDir === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
    else process.env.PI_CODING_AGENT_SESSION_DIR = prevSessionDir;
    rmSync(rootDir, { recursive: true, force: true });
  });

  test("retains the busy timestamp in session detail and list after interrupting a live run", async () => {
    const directory = join(rootDir, "execution-times");
    const sessionDir = join(directory, "pi-sessions");
    mkdirSync(sessionDir, { recursive: true });
    process.env.PI_CODING_AGENT_SESSION_DIR = sessionDir;
    const server = startBridgeServer({ hostname: "127.0.0.1", port: 0, version: "local" });
    const sse = await openSseCollector(server.url.origin);
    const sessions = `${server.url.origin}/api/session`;
    try {
      const created = await fetch(sessions, { method: "POST", body: JSON.stringify({ location: { directory } }) });
      const { data: { id } } = await created.json() as { data: SessionInfo };
      const session = `${sessions}/${id}`;
      expect((await fetch(`${session}/prompt`, { method: "POST", body: JSON.stringify({ text: "slow" }) })).status).toBe(200);
      await sse.waitFor(event => event.type === "session.execution.started");
      await sse.waitFor(event => event.type === "session.text.delta");
      const { data: active } = await (await fetch(session)).json() as { data: SessionInfo };
      expect(active.time.busy).toEqual(expect.any(Number));
      expect((await fetch(`${session}/interrupt`, { method: "POST" })).status).toBe(200);
      await sse.waitFor(event => event.type === "session.execution.interrupted" || event.type === "session.execution.failed" || event.type === "session.execution.succeeded");
      const { data: settled } = await (await fetch(session)).json() as { data: SessionInfo };
      expect(settled.time.busy).toBe(active.time.busy);
      expect(settled.time.idle).toBeGreaterThanOrEqual(active.time.busy!);
      const { data: listed } = await (await fetch(sessions)).json() as { data: SessionInfo[] };
      expect(listed).toContainEqual(expect.objectContaining({ id, time: settled.time }));
    } finally {
      await sse.close();
      await server.close();
    }
  });

  test("creates a session under Rune's ID so the prompt that follows at once finds it", async () => {
    const directory = join(rootDir, "rune-id");
    const sessionDir = join(directory, "pi-sessions");
    mkdirSync(sessionDir, { recursive: true });
    process.env.PI_CODING_AGENT_SESSION_DIR = sessionDir;
    const server = startBridgeServer({ hostname: "127.0.0.1", port: 0, version: "local" });
    const sse = await openSseCollector(server.url.origin);
    const sessions = `${server.url.origin}/api/session`;
    const create = (id: unknown) => fetch(sessions, { method: "POST", body: JSON.stringify({ id, location: { directory } }) });
    try {
      // opencode-kit client.rs `start_as`: POST /api/session with the app's ID, then POST its /prompt.
      const id = "ses_0123456789abcDEFghiJKLmn";
      expect((await (await create(id)).json() as { data: SessionInfo }).data.id).toBe(id);
      expect((await fetch(`${sessions}/${id}/prompt`, { method: "POST", body: JSON.stringify({ text: "hello" }) })).status).toBe(200);
      await sse.waitFor(event => event.type === "session.execution.succeeded" || event.type === "session.execution.failed");
      expect(sse.events.some(event => event.type === "session.execution.succeeded")).toBe(true);

      // A retried create returns the same session, now saved by Pi.
      expect((await (await create(id)).json() as { data: SessionInfo }).data.id).toBe(id);
      expect((await fetch(`${sessions}/${id}`)).status).toBe(200);
      expect((await create("ses_cli_x")).status).toBe(400);
      expect((await create("ses_../x")).status).toBe(400);
    } finally {
      await sse.close();
      await server.close();
    }
  });

  test("applies the model from Rune's create request before the first prompt", async () => {
    const directory = join(rootDir, "create-model");
    const sessionDir = join(directory, "pi-sessions");
    mkdirSync(sessionDir, { recursive: true });
    process.env.PI_CODING_AGENT_SESSION_DIR = sessionDir;
    const server = startBridgeServer({ hostname: "127.0.0.1", port: 0, version: "local" });
    const sse = await openSseCollector(server.url.origin);
    const sessions = `${server.url.origin}/api/session`;
    try {
      // opencode-kit client.rs `start_as`: `{id, location, agent, model:{id, providerID, variant}}`, then the prompt with no switches.
      const model = { id: "deepseek-v4.1-flash-free", providerID: "opencode", variant: "high" };
      const id = "ses_0123456789abcCreateModel";
      const created = await fetch(sessions, { method: "POST", body: JSON.stringify({ id, location: { directory }, agent: "pi", model }) });
      expect((await created.json() as { data: SessionInfo }).data.model).toEqual(model);
      expect((await fetch(`${sessions}/${id}/prompt`, { method: "POST", body: JSON.stringify({ text: "hello" }) })).status).toBe(200);
      await sse.waitFor(event => event.type === "session.execution.succeeded");
      const { data: messages } = await (await fetch(`${sessions}/${id}/message`)).json() as { data: Array<{ type: string; model?: unknown }> };
      expect(messages.find(message => message.type === "assistant")?.model).toEqual(model);

      const badVariant = await fetch(sessions, { method: "POST", body: JSON.stringify({ location: { directory }, model: { ...model, variant: "turbo" } }) });
      expect(badVariant.status).toBe(400);
    } finally {
      await sse.close();
      await server.close();
    }
  });

  test("queues a prompt while every Pi process is busy, shows it busy, and ends the wait on interrupt", async () => {
    const directory = join(rootDir, "queued");
    const sessionDir = join(directory, "pi-sessions");
    mkdirSync(sessionDir, { recursive: true });
    process.env.PI_CODING_AGENT_SESSION_DIR = sessionDir;
    process.env.DAISY_BLOOM_MAX_PROCESSES = "1";
    const server = startBridgeServer({ hostname: "127.0.0.1", port: 0, version: "local" });
    delete process.env.DAISY_BLOOM_MAX_PROCESSES;
    const sse = await openSseCollector(server.url.origin);
    const sessions = `${server.url.origin}/api/session`;
    const create = async (id: string) => fetch(sessions, { method: "POST", body: JSON.stringify({ id, location: { directory } }) });
    const prompt = (id: string, text: string) => fetch(`${sessions}/${id}/prompt`, { method: "POST", body: JSON.stringify({ text }) });
    const settled = (id: string) => (event: Record<string, unknown>) =>
      typeof event.type === "string" && event.type.startsWith("session.execution.") && event.type !== "session.execution.started"
      && (event.data as { sessionID?: string } | undefined)?.sessionID === id;
    try {
      for (const id of ["ses_runs", "ses_waits", "ses_gives"]) await create(id);
      expect((await prompt("ses_runs", "slow")).status).toBe(200);
      await sse.waitFor(event => event.type === "session.text.delta");
      expect((await prompt("ses_waits", "hello")).status).toBe(200);
      expect((await prompt("ses_gives", "hello")).status).toBe(200);
      await Bun.sleep(200);
      const { data: active } = await (await fetch(`${sessions}/active`)).json() as { data: Record<string, unknown> };
      expect(Object.keys(active).sort()).toEqual(["ses_gives", "ses_runs", "ses_waits"]);

      // Interrupting a queued prompt ends its wait; it never got a Pi process.
      expect((await fetch(`${sessions}/ses_gives/interrupt`, { method: "POST" })).status).toBe(200);
      expect((await sse.waitFor(settled("ses_gives"))).type).toBe("session.execution.interrupted");
      expect(sse.events.some(settled("ses_waits"))).toBe(false);

      // The queued prompt runs once the slot frees.
      expect((await fetch(`${sessions}/ses_runs/interrupt`, { method: "POST" })).status).toBe(200);
      expect((await sse.waitFor(settled("ses_waits"), 10_000)).type).toBe("session.execution.succeeded");
    } finally {
      await sse.close();
      await server.close();
    }
  });

  test("replays all captured requests and verifies response status and shape against recordings", async () => {
    const files = readdirSync(CAPTURE_DIR).filter((f) => f.endsWith(".jsonl")).sort();
    expect(files.length).toBeGreaterThanOrEqual(7);

    // Aggregate recorded vs actual JSON responses per endpoint across all scenarios so
    // optional/state-dependent fields (e.g. error vs success, empty vs populated) are compared faithfully.
    const recordedBodies = new Map<string, unknown[]>();
    const actualBodies = new Map<string, unknown[]>();
    const statusDiffs: Diff[] = [];
    let replayedCount = 0;

    function pushBody(map: Map<string, unknown[]>, endpoint: string, body: unknown) {
      const list = map.get(endpoint) ?? [];
      list.push(body);
      map.set(endpoint, list);
    }

    for (const file of files) {
      const scenario = file.replace(/\.jsonl$/, "");
      const workRoot = join(rootDir, scenario);
      const scratchDir = join(workRoot, "scratch");
      const freshDir = join(workRoot, "fresh");
      const defaultProjectDir = join(workRoot, "rune", "Documents", "Default Project");
      const homeDir = join(workRoot, "home");
      const sessionDir = join(workRoot, "pi-sessions");
      makeScratchRepo(scratchDir);
      mkdirSync(freshDir, { recursive: true });
      mkdirSync(defaultProjectDir, { recursive: true });
      mkdirSync(homeDir, { recursive: true });
      mkdirSync(sessionDir, { recursive: true });
      process.env.PI_CODING_AGENT_SESSION_DIR = sessionDir;

      const dirMap = new Map<string, string>([
        ["/tmp/daisy-bloom-oracle/scratch", scratchDir],
        ["/tmp/daisy-bloom-oracle/fresh", freshDir],
        ["/tmp/daisy-bloom-oracle/rune/Documents/Default Project", defaultProjectDir],
        ["/tmp/daisy-bloom-oracle/home", homeDir],
      ]);
      const idMap = new Map<string, string>();
      const cursorMap = new Map<string, string | null>();

      const lines = readFileSync(join(CAPTURE_DIR, file), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((raw) => JSON.parse(raw) as CapturedLine);

      const createdSessions = new Set<string>();
      const preExistingSessions = new Set<string>();
      for (const line of lines) {
        if (line.kind !== "http") continue;
        const h = line as CapturedHttp;
        if (h.method === "POST" && h.path === "/api/session" && isPlainObject(h.resBody) && isPlainObject(h.resBody.data) && typeof h.resBody.data.id === "string") {
          createdSessions.add(h.resBody.data.id);
        }
        const m = h.path.match(/\/(ses_[A-Za-z0-9]+)/);
        if (m && !createdSessions.has(m[1]!)) preExistingSessions.add(m[1]!);
      }
      for (const sesId of preExistingSessions) seedPiSession(sessionDir, sesId, scratchDir);

      const server = startBridgeServer({ hostname: "127.0.0.1", port: 0, version: "local" });
      const sse = await openSseCollector(server.url.origin);
      try {
        const connected = await sse.waitFor((ev) => ev.type === "server.connected");
        const firstRecordedSse = lines.find((l): l is CapturedSse =>
          l.kind === "sse" && "frame" in l && isPlainObject(l.frame) && l.frame.type === "server.connected");
        if (firstRecordedSse?.frame) {
          pushBody(recordedBodies, "SSE server.connected", firstRecordedSse.frame);
          pushBody(actualBodies, "SSE server.connected", connected);
        }

        // Prime the project registry for scenarios whose recordings had pre-existing projects on disk.
        if (preExistingSessions.size > 0) {
          const locRes = await fetch(`${server.url.origin}/api/location?${new URLSearchParams({ "location[directory]": scratchDir })}`);
          const locJson = await locRes.json() as { project?: { id?: string } };
          if (locJson.project?.id) {
            for (const line of lines) {
              if (line.kind !== "http") continue;
              const h = line as CapturedHttp;
              if (h.method === "GET" && h.path === "/api/project" && Array.isArray(h.resBody)) {
                const scratchRec = h.resBody.find((p): p is { id: string; canonical: string } =>
                  isPlainObject(p) && p.canonical === "/tmp/daisy-bloom-oracle/scratch" && typeof p.id === "string");
                if (scratchRec) idMap.set(scratchRec.id, locJson.project.id);
              }
            }
          }
        }

        let activePromptWait: Promise<unknown> | undefined;
        for (const line of lines) {
          if (line.kind !== "http") continue;
          const h = line as CapturedHttp;
          const endpoint = `${h.method} ${normalizeRoute(h.path)}`;

          if (h.method === "GET" && h.path === "/api/event") {
            expect(sse.res.status).toBe(h.status);
            expect(sse.res.headers.get("content-type")?.split(";")[0]).toBe(h.contentType?.split(";")[0]);
            replayedCount += 1;
            continue;
          }

          // A held call: it answers only when the desktop detaches (src/browser/routes.test.ts covers it).
          if (h.method === "POST" && h.path === "/api/rpc/experimental.browser/attach") continue;

          if (activePromptWait && h.method === "GET" && /^\/api\/session\/ses_[^/]+$/.test(h.path)) {
            await activePromptWait;
            activePromptWait = undefined;
          }

          if (h.method === "POST" && h.path.endsWith("/interrupt")) {
            await sse.waitFor((ev) => ev.type === "session.text.delta");
          }

          const rewrittenPath = rewriteString(h.path, dirMap, idMap);
          const params = new URLSearchParams();
          let skipCursor = false;
          for (const [k, rawVal] of Object.entries(h.query ?? {})) {
            if (k === "cursor") {
              const mapped = cursorMap.get(rawVal);
              if (!mapped) {
                skipCursor = true;
                continue;
              }
              params.set(k, mapped);
              continue;
            }
            params.set(k, rewriteString(rawVal, dirMap, idMap));
          }
          if (skipCursor) continue;

          const url = `${server.url.origin}${rewrittenPath}${params.size ? `?${params.toString()}` : ""}`;
          const body = h.reqBody !== undefined ? JSON.stringify(rewriteValue(h.reqBody, dirMap, idMap)) : undefined;
          const res = await fetch(url, {
            method: h.method,
            headers: body !== undefined ? { "content-type": "application/json" } : undefined,
            body,
          });
          replayedCount += 1;

          if (res.status !== h.status) {
            statusDiffs.push({ endpoint, kind: "status", path: "$", detail: `recorded ${h.status}, actual ${res.status} (${file})` });
            await res.arrayBuffer();
            continue;
          }

          if (h.status === 204) {
            expect(await res.text()).toBe("");
            continue;
          }

          if (h.contentType?.startsWith("application/octet-stream")) {
            expect(res.headers.get("content-type")?.split(";")[0]).toBe("application/octet-stream");
            const buf = await res.arrayBuffer();
            expect(buf.byteLength).toBeGreaterThan(0);
            continue;
          }

          const actualBody: unknown = await res.json();

          if (h.method === "GET" && h.path === "/api/location" && isPlainObject(h.resBody) && isPlainObject(h.resBody.project) && isPlainObject(actualBody) && isPlainObject(actualBody.project)) {
            if (typeof h.resBody.project.id === "string" && typeof actualBody.project.id === "string") {
              idMap.set(h.resBody.project.id, actualBody.project.id);
            }
          }
          if (h.method === "POST" && h.path === "/api/session" && isPlainObject(h.resBody) && isPlainObject(h.resBody.data) && isPlainObject(actualBody) && isPlainObject(actualBody.data)) {
            if (typeof h.resBody.data.id === "string" && typeof actualBody.data.id === "string") {
              idMap.set(h.resBody.data.id, actualBody.data.id);
            }
          }
          if (h.method === "POST" && h.path.endsWith("/terminal") && isPlainObject(h.resBody) && isPlainObject(h.resBody.data) && isPlainObject(actualBody) && isPlainObject(actualBody.data)) {
            if (typeof h.resBody.data.id === "string" && typeof actualBody.data.id === "string") {
              idMap.set(h.resBody.data.id, actualBody.data.id);
            }
          }
          if (h.method === "GET" && h.path.endsWith("/message") && isPlainObject(h.resBody) && isPlainObject(h.resBody.cursor) && isPlainObject(actualBody) && isPlainObject(actualBody.cursor)) {
            if (typeof h.resBody.cursor.next === "string") {
              cursorMap.set(h.resBody.cursor.next, typeof actualBody.cursor.next === "string" ? actualBody.cursor.next : null);
            }
          }
          if (h.method === "POST" && h.path.endsWith("/prompt")) {
            const promptText = isPlainObject(h.reqBody) && typeof h.reqBody.text === "string" ? h.reqBody.text : "";
            if (!promptText.toLowerCase().includes("slow")) {
              activePromptWait = sse.waitFor((ev) =>
                ev.type === "session.execution.succeeded" || ev.type === "session.execution.failed",
              );
            }
          }
          if (h.method === "POST" && h.path.endsWith("/interrupt")) {
            activePromptWait = sse.waitFor((ev) =>
              ev.type === "session.execution.interrupted"
              || ev.type === "session.execution.failed"
              || ev.type === "session.execution.succeeded",
            );
          }

          pushBody(recordedBodies, endpoint, h.resBody);
          pushBody(actualBodies, endpoint, actualBody);
        }
        if (activePromptWait) await activePromptWait;
      } finally {
        await sse.close();
        await server.close();
      }
    }

    expect(replayedCount).toBeGreaterThanOrEqual(340);

    const allDiffs: Diff[] = [...statusDiffs];
    for (const [endpoint, recList] of [...recordedBodies].sort(([a], [b]) => a.localeCompare(b))) {
      const actList = actualBodies.get(endpoint) ?? [];
      compareValueSets(recList, actList, endpoint, "$", allDiffs);
    }

    const allowed = new Map(DELIBERATE_DIFFERENCES.map((d) => [diffKey(d), d]));
    const observed = new Map<string, Diff>();
    for (const d of allDiffs) observed.set(diffKey(d), d);

    const unexpected = [...observed.entries()]
      .filter(([key]) => !allowed.has(key))
      .map(([, d]) => `${d.endpoint} [${d.kind}] ${d.path}: ${d.detail}`);

    const staleAllowances = [...allowed.entries()]
      .filter(([key]) => !observed.has(key))
      .map(([key]) => key);

    expect(unexpected).toEqual([]);
    expect(staleAllowances).toEqual([]);
  }, 120_000);
});

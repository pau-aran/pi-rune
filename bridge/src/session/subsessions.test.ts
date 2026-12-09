import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { components } from "../opencode-api";
import { startBridgeServer } from "../server";
import {
  initialSessionLifecycle, projectSessionStatus, stepSessionLifecycle, type SessionLifecycleState,
} from "./status";

type SessionInfo = components["schemas"]["Session.Info"];
const FAKE_PI_BIN = resolve(import.meta.dir, "..", "..", "tools", "parity", "fake-pi-rpc.js");

async function openSse(baseUrl: string) {
  const res = await fetch(`${baseUrl}/api/event`);
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  const events: Record<string, unknown>[] = [];
  const waiters: Array<(ev: Record<string, unknown>) => void> = [];
  let closed = false;

  const pump = (async () => {
    let buffer = "";
    try {
      while (!closed) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += value;
        for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
          const chunk = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          for (const line of chunk.split("\n")) {
            if (!line.startsWith("data: ")) continue;
            const parsed = JSON.parse(line.slice(6)) as Record<string, unknown>;
            events.push(parsed);
            for (const w of waiters) w(parsed);
          }
        }
      }
    } catch { /* stream closed */ }
  })();

  function waitFor(match: (ev: Record<string, unknown>) => boolean, timeoutMs = 4000): Promise<Record<string, unknown>> {
    const existing = events.find(match);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolveWait, rejectWait) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(onEvent);
        if (idx >= 0) waiters.splice(idx, 1);
        rejectWait(new Error(`Timed out waiting for SSE event (saw ${events.map(e => String(e.type)).join(", ")})`));
      }, timeoutMs);
      const onEvent = (ev: Record<string, unknown>) => {
        if (!match(ev)) return;
        clearTimeout(timer);
        const idx = waiters.indexOf(onEvent);
        if (idx >= 0) waiters.splice(idx, 1);
        resolveWait(ev);
      };
      waiters.push(onEvent);
    });
  }

  return {
    events,
    waitFor,
    async close() {
      closed = true;
      await reader.cancel().catch(() => {});
      await pump;
    },
  };
}

describe("session lifecycle state machine", () => {
  test("tracks idle -> working -> blocked -> working -> done -> idle transitions", () => {
    let state: SessionLifecycleState = { type: "idle" };
    expect(projectSessionStatus(state)).toEqual({ status: "idle", unseen: false, pendingForms: 0 });

    state = stepSessionLifecycle(state, { type: "run-started", now: 100 });
    expect(projectSessionStatus(state)).toEqual({ status: "working", unseen: false, pendingForms: 0, startedAt: 100 });

    state = stepSessionLifecycle(state, { type: "form-opened" });
    state = stepSessionLifecycle(state, { type: "form-opened" });
    expect(projectSessionStatus(state)).toEqual({ status: "blocked", unseen: false, pendingForms: 2, startedAt: 100 });

    state = stepSessionLifecycle(state, { type: "form-closed" });
    expect(projectSessionStatus(state).status).toBe("blocked");
    expect(projectSessionStatus(state).pendingForms).toBe(1);

    state = stepSessionLifecycle(state, { type: "form-closed" });
    expect(projectSessionStatus(state)).toEqual({ status: "working", unseen: false, pendingForms: 0, startedAt: 100 });

    state = stepSessionLifecycle(state, { type: "run-finished", outcome: "succeeded", now: 250 });
    expect(projectSessionStatus(state)).toEqual({
      status: "done",
      unseen: true,
      pendingForms: 0,
      outcome: "succeeded",
      completedAt: 250,
    });

    // Viewing an older timestamp keeps done unseen; viewing at/after completion clears it to idle.
    state = stepSessionLifecycle(state, { type: "viewed", at: 200 });
    expect(projectSessionStatus(state).status).toBe("done");
    state = stepSessionLifecycle(state, { type: "viewed", at: 250 });
    expect(projectSessionStatus(state)).toEqual({ status: "idle", unseen: false, pendingForms: 0 });

    // Initial state from persisted timestamps marks unviewed idle sessions as done.
    expect(projectSessionStatus(initialSessionLifecycle({ time: { idle: 500 }, outcome: "failed" }))).toEqual({
      status: "done",
      unseen: true,
      pendingForms: 0,
      outcome: "failed",
      completedAt: 500,
    });
    expect(projectSessionStatus(initialSessionLifecycle({ time: { idle: 500, viewed: 500 } })).status).toBe("idle");
  });
});

describe("child sessions, parentID persistence, and control routes", () => {
  test("creates children (including in another folder), persists parentID across bridge restarts, and filters lists", async () => {
    const root = mkdtempSync(join(tmpdir(), "daisy-bloom-subsessions-"));
    const stateDirectory = join(root, "state");
    const sessionDir = join(root, "pi-sessions");
    const parentDir = join(root, "proj-a");
    const childDir = join(root, "proj-b");
    mkdirSync(sessionDir, { recursive: true });
    mkdirSync(parentDir, { recursive: true });
    mkdirSync(childDir, { recursive: true });

    const prevBin = process.env.DAISY_BLOOM_PI_BIN;
    const prevSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR;
    process.env.DAISY_BLOOM_PI_BIN = FAKE_PI_BIN;
    process.env.PI_CODING_AGENT_SESSION_DIR = sessionDir;

    let server1 = startBridgeServer({ hostname: "127.0.0.1", port: 0, version: "test", stateDirectory });
    const sse = await openSse(server1.url.origin);
    let server2: ReturnType<typeof startBridgeServer> | undefined;

    try {
      const api = server1.url.origin;
      // Reject unknown parent and self-parenting.
      const missingParent = await fetch(`${api}/api/session`, {
        method: "POST",
        body: JSON.stringify({ parentID: "ses_missingParent123", location: { directory: parentDir } }),
      });
      expect(missingParent.status).toBe(404);

      const selfParent = await fetch(`${api}/api/session`, {
        method: "POST",
        body: JSON.stringify({ id: "ses_self123", parentID: "ses_self123", location: { directory: parentDir } }),
      });
      expect(selfParent.status).toBe(400);

      // Create parent session.
      const parentRes = await fetch(`${api}/api/session`, {
        method: "POST",
        body: JSON.stringify({ title: "Parent", location: { directory: parentDir } }),
      });
      expect(parentRes.status).toBe(200);
      const { data: parent } = await parentRes.json() as { data: SessionInfo };
      expect(parent.parentID).toBeUndefined();

      // Child 1 inherits parent's directory when location is omitted.
      const child1Res = await fetch(`${api}/api/session`, {
        method: "POST",
        body: JSON.stringify({ parentID: parent.id, title: "Child 1" }),
      });
      expect(child1Res.status).toBe(200);
      const { data: child1 } = await child1Res.json() as { data: SessionInfo };
      expect(child1.parentID).toBe(parent.id);
      expect(child1.location.directory).toBe(parent.location.directory);

      // Child 2 spawns in a different project directory.
      const child2Res = await fetch(`${api}/api/session`, {
        method: "POST",
        body: JSON.stringify({ parentID: parent.id, title: "Child 2", location: { directory: childDir } }),
      });
      expect(child2Res.status).toBe(200);
      const { data: child2 } = await child2Res.json() as { data: SessionInfo };
      expect(child2.parentID).toBe(parent.id);
      expect(child2.location.directory).toContain("proj-b");

      // session.created SSE carries parentID so Rune registers the child immediately.
      const createdEv = await sse.waitFor(ev =>
        ev.type === "session.created" && (ev.data as { sessionID?: string })?.sessionID === child2.id);
      expect((createdEv.data as { parentID?: string }).parentID).toBe(parent.id);

      // Prompt parent and both children so Pi writes their JSONL files on disk.
      for (const sid of [parent.id, child1.id, child2.id]) {
        const prompted = await fetch(`${api}/api/pi/sessions/${sid}/prompt`, {
          method: "POST",
          body: JSON.stringify({ text: "check calc.py", wait: true, timeoutMs: 5000 }),
        });
        expect(prompted.status).toBe(200);
        const body = await prompted.json() as { ok: boolean; status: string; lastReply: string };
        expect(body.ok).toBe(true);
        expect(body.status).toBe("done");
        expect(body.lastReply).toContain("calc.py defines add and sub.");
      }

      // Filter by parentID and parentID=null.
      const childrenOnly = await (await fetch(`${api}/api/session?parentID=${parent.id}`)).json() as { data: SessionInfo[] };
      expect(childrenOnly.data.map(s => s.id).sort()).toEqual([child1.id, child2.id].sort());
      const rootsOnly = await (await fetch(`${api}/api/session?parentID=null`)).json() as { data: SessionInfo[] };
      expect(rootsOnly.data.map(s => s.id)).toEqual([parent.id]);

      // Open event publishes pi.session.open; focus=false keeps done unseen, focus=true marks viewed (idle).
      const openBg = await fetch(`${api}/api/pi/sessions/${child1.id}/open`, {
        method: "POST",
        body: JSON.stringify({ focus: false }),
      });
      expect(openBg.status).toBe(200);
      const openEv = await sse.waitFor(ev =>
        ev.type === "pi.session.open" && (ev.data as { sessionID?: string })?.sessionID === child1.id);
      expect(openEv.data).toMatchObject({ sessionID: child1.id, parentID: parent.id, focus: false });
      const stillDone = await (await fetch(`${api}/api/pi/sessions/${child1.id}`)).json() as { session: { status: string; unseen: boolean } };
      expect(stillDone.session.status).toBe("done");
      expect(stillDone.session.unseen).toBe(true);

      const openFocus = await fetch(`${api}/api/pi/sessions/${child1.id}/open`, {
        method: "POST",
        body: JSON.stringify({ focus: true }),
      });
      expect(openFocus.status).toBe(200);
      const nowIdle = await (await fetch(`${api}/api/pi/sessions/${child1.id}`)).json() as { session: { status: string; unseen: boolean } };
      expect(nowIdle.session.status).toBe("idle");
      expect(nowIdle.session.unseen).toBe(false);

      // Restart the bridge against the same stateDirectory and verify parentID + viewed survive!
      await sse.close();
      await server1.close();
      server2 = startBridgeServer({ hostname: "127.0.0.1", port: 0, version: "test", stateDirectory });
      const api2 = server2.url.origin;

      const c1After = await (await fetch(`${api2}/api/session/${child1.id}`)).json() as { data: SessionInfo };
      const c2After = await (await fetch(`${api2}/api/session/${child2.id}`)).json() as { data: SessionInfo };
      expect(c1After.data.parentID).toBe(parent.id);
      expect(c2After.data.parentID).toBe(parent.id);

      const listedChildren = await (await fetch(`${api2}/api/session?parentID=${parent.id}`)).json() as { data: SessionInfo[] };
      expect(listedChildren.data.map(s => s.id).sort()).toEqual([child1.id, child2.id].sort());

      // child1 was viewed before restart -> idle; child2 was not viewed -> done.
      const c1Status = await (await fetch(`${api2}/api/pi/sessions/${child1.id}`)).json() as { session: { status: string } };
      const c2Status = await (await fetch(`${api2}/api/pi/sessions/${child2.id}`)).json() as { session: { status: string } };
      expect(c1Status.session.status).toBe("idle");
      expect(c2Status.session.status).toBe("done");

      // Read supports --lines slicing.
      const readRes = await (await fetch(`${api2}/api/pi/sessions/${child2.id}/read?lines=1`)).json() as {
        ok: boolean; lastReply: string; lines: string[]; messages: unknown[];
      };
      expect(readRes.ok).toBe(true);
      expect(readRes.lastReply).toBe("calc.py defines add and sub.");
      expect(readRes.lines).toEqual(["calc.py defines add and sub."]);
      expect(readRes.messages.length).toBeGreaterThanOrEqual(2);
    } finally {
      await sse.close().catch(() => {});
      await server1.close().catch(() => {});
      await server2?.close().catch(() => {});
      if (prevBin === undefined) delete process.env.DAISY_BLOOM_PI_BIN;
      else process.env.DAISY_BLOOM_PI_BIN = prevBin;
      if (prevSessionDir === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
      else process.env.PI_CODING_AGENT_SESSION_DIR = prevSessionDir;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("reports blocked status on pending extension UI forms and wakes wait on transitions", async () => {
    const root = mkdtempSync(join(tmpdir(), "daisy-bloom-blocked-"));
    const sessionDir = join(root, "sessions");
    const workDir = join(root, "work");
    mkdirSync(sessionDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });

    // Minimal fake Pi that asks a confirm dialog during a prompt, then finishes once answered.
    const formPi = join(root, "form-pi.js");
    writeFileSync(formPi, `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
let userMsg;
rl.on("line", (line) => {
  const cmd = JSON.parse(line);
  if (cmd.type === "get_state") {
    emit({ type: "response", id: cmd.id, command: "get_state", success: true, data: {
      model: { id: "m", name: "m", provider: "p", api: "openai-completions", baseUrl: "http://127.0.0.1:1", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 },
      thinkingLevel: "off", isStreaming: false, isCompacting: false, sessionId: "ses_form", messageCount: 0, pendingMessageCount: 0,
    }});
  } else if (cmd.type === "prompt") {
    emit({ type: "response", id: cmd.id, command: "prompt", success: true, data: { disposition: "started" } });
    userMsg = { role: "user", content: [{ type: "text", text: cmd.message }], timestamp: Date.now() };
    emit({ type: "agent_start" });
    emit({ type: "turn_start" });
    emit({ type: "message_start", message: userMsg });
    emit({ type: "message_end", message: userMsg });
    setTimeout(() => {
      emit({ type: "extension_ui_request", id: "req_1", method: "confirm", title: "Proceed?", message: "Confirm action" });
    }, 30);
  } else if (cmd.type === "extension_ui_response" && cmd.id === "req_1") {
    const ts = Date.now();
    const asst = { role: "assistant", content: [{ type: "text", text: cmd.confirmed ? "Approved!" : "Declined!" }], api: "openai-completions", provider: "p", model: "m", usage: { input: 1, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", rawStopReason: "stop", thinkingLevel: "off", timestamp: ts };
    emit({ type: "message_start", message: { ...asst, content: [] } });
    emit({ type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 0 } });
    emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: asst.content[0].text } });
    emit({ type: "message_update", assistantMessageEvent: { type: "text_end", contentIndex: 0, content: asst.content[0].text } });
    emit({ type: "message_end", message: asst });
    emit({ type: "turn_end", message: asst, toolResults: [] });
    emit({ type: "agent_end", messages: [userMsg, asst] });
    emit({ type: "agent_settled" });
  }
});
`);
    chmodSync(formPi, 0o755);

    const prevBin = process.env.DAISY_BLOOM_PI_BIN;
    const prevSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR;
    process.env.DAISY_BLOOM_PI_BIN = formPi;
    process.env.PI_CODING_AGENT_SESSION_DIR = sessionDir;

    const server = startBridgeServer({ hostname: "127.0.0.1", port: 0, version: "test" });
    try {
      const api = server.url.origin;
      const { data: ses } = await (await fetch(`${api}/api/session`, {
        method: "POST",
        body: JSON.stringify({ location: { directory: workDir } }),
      })).json() as { data: SessionInfo };

      // Prompt with wait=true settles immediately on "blocked" when the form opens.
      const promptRes = await fetch(`${api}/api/pi/sessions/${ses.id}/prompt`, {
        method: "POST",
        body: JSON.stringify({ text: "ask me", wait: true, timeoutMs: 4000 }),
      });
      expect(promptRes.status).toBe(200);
      const promptBody = await promptRes.json() as { status: string; pendingForms: number };
      expect(promptBody.status).toBe("blocked");
      expect(promptBody.pendingForms).toBe(1);

      // Sending another prompt while blocked returns 409 session_blocked.
      const rejected = await fetch(`${api}/api/pi/sessions/${ses.id}/prompt`, {
        method: "POST",
        body: JSON.stringify({ text: "second" }),
      });
      expect(rejected.status).toBe(409);
      expect((await rejected.json() as { error: string }).error).toBe("session_blocked");

      // Waiting for "done" wakes up once the form is answered.
      const waitPromise = fetch(`${api}/api/pi/sessions/${ses.id}/wait`, {
        method: "POST",
        body: JSON.stringify({ until: ["done"], timeoutMs: 4000 }),
      });
      const replyRes = await fetch(`${api}/api/session/${ses.id}/form/frm_req_1/reply`, {
        method: "POST",
        body: JSON.stringify({ answer: { answer: true } }),
      });
      expect(replyRes.status).toBe(204);
      const waited = await (await waitPromise).json() as { ok: boolean; status: string; outcome: string };
      expect(waited).toMatchObject({ ok: true, status: "done", outcome: "succeeded" });
    } finally {
      await server.close();
      if (prevBin === undefined) delete process.env.DAISY_BLOOM_PI_BIN;
      else process.env.DAISY_BLOOM_PI_BIN = prevBin;
      if (prevSessionDir === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
      else process.env.PI_CODING_AGENT_SESSION_DIR = prevSessionDir;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

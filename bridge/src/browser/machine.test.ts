import { describe, expect, test } from "bun:test";
import { DETACHED, REQUEST_TIMEOUT_MS, selectConnection, stepAttachment, type Attachment, type AttachmentEvent, type BrowserCommand } from "./machine";

const command: BrowserCommand = { action: { type: "click", tabID: "tab_1", ref: "e1" }, files: [] };

function run(events: AttachmentEvent[], state: Attachment = DETACHED) {
  const effects = [];
  for (const event of events) {
    const next = stepAttachment(state, event);
    state = next.state;
    effects.push(...next.effects);
  }
  return { state, effects };
}

const attach = (attempt: number, connectionID: string): AttachmentEvent => ({ type: "attach.started", attempt, connectionID });
const start = (requestID: string, connectionID = "c1"): AttachmentEvent => ({ type: "request.started", connectionID, requestID, command });

describe("browser attachment machine", () => {
  test("an attach is attached at once and says so on the control stream", () => {
    const { state, effects } = run([attach(1, "c1")]);
    expect(state).toEqual({ status: "attached", attempt: 1, connectionID: "c1", tabs: { tabs: [], focusedTabID: null }, pending: new Map() });
    expect(effects).toEqual([{ type: "emit-control", control: { type: "attached", connectionID: "c1", version: 4 } }]);
  });

  test("a tool call without an attachment fails with the open-a-tab error", () => {
    const selected = selectConnection(DETACHED);
    expect(selected.ok).toBe(false);
    if (!selected.ok) expect(selected.error.message).toContain("Open a browser tab in this session in Daisy Bloom first");
    const { effects } = run([start("r1")]);
    expect(effects).toEqual([{ type: "settle-request", requestID: "r1", settlement: { ok: false, error: expect.objectContaining({ code: "disconnected" }) } }]);
  });

  test("the desktop's tab inventory is kept for its own connection only", () => {
    const tabs = { tabs: [], focusedTabID: "tab_x" };
    const { state } = run([attach(1, "c1"), { type: "state.updated", connectionID: "c2", tabs }]);
    expect(state.status === "attached" && state.tabs.focusedTabID).toBeNull();
    const kept = run([{ type: "state.updated", connectionID: "c1", tabs }], state).state;
    expect(kept.status === "attached" && kept.tabs).toEqual(tabs);
  });

  test("a command is announced, timed, and settled by the desktop's result", () => {
    const started = run([attach(1, "c1"), start("r1")]);
    expect(started.effects.slice(1)).toEqual([
      { type: "emit-control", control: { type: "command", connectionID: "c1", requestID: "r1" } },
      { type: "start-timer", connectionID: "c1", requestID: "r1", ms: REQUEST_TIMEOUT_MS },
    ]);
    expect(started.state.status === "attached" && started.state.pending.get("r1")).toEqual(command);
    const result = { value: { ok: 1 }, files: [] };
    const done = run([{ type: "request.settled", connectionID: "c1", requestID: "r1", outcome: { type: "success", result } }], started.state);
    expect(done.effects).toEqual([{ type: "settle-request", requestID: "r1", settlement: { ok: true, result } }]);
    expect(done.state.status === "attached" && done.state.pending.size).toBe(0);
    // A replayed result changes nothing.
    expect(run([{ type: "request.settled", connectionID: "c1", requestID: "r1", outcome: { type: "success", result } }], done.state).effects).toEqual([]);
  });

  test("a desktop failure keeps its code", () => {
    const { effects } = run([attach(1, "c1"), start("r1"), { type: "request.settled", connectionID: "c1", requestID: "r1", outcome: { type: "failure", code: "stale_ref", message: "Gone." } }]);
    expect(effects.at(-1)).toEqual({ type: "settle-request", requestID: "r1", settlement: { ok: false, error: { code: "stale_ref", message: "[browser.stale_ref] Gone." } } });
  });

  test("a command that times out fails and is cancelled on the desktop", () => {
    const { state, effects } = run([attach(1, "c1"), start("r1"), { type: "request.timed-out", connectionID: "c1", requestID: "r1" }]);
    expect(effects.slice(-2)).toEqual([
      { type: "settle-request", requestID: "r1", settlement: { ok: false, error: expect.objectContaining({ code: "timeout" }) } },
      { type: "emit-control", control: { type: "cancel", connectionID: "c1", requestID: "r1" } },
    ]);
    expect(state.status === "attached" && state.pending.size).toBe(0);
  });

  test("an aborted tool call cancels its command", () => {
    const { effects } = run([attach(1, "c1"), start("r1"), { type: "request.cancelled", connectionID: "c1", requestID: "r1" }]);
    expect(effects.slice(-1)).toEqual([{ type: "emit-control", control: { type: "cancel", connectionID: "c1", requestID: "r1" } }]);
  });

  test("a desktop that detaches mid-command fails the command and closes", () => {
    const { state, effects } = run([attach(1, "c1"), start("r1"), { type: "attach.closed", attempt: 1 }]);
    expect(state).toEqual(DETACHED);
    expect(effects.slice(-2)).toEqual([
      { type: "settle-request", requestID: "r1", settlement: { ok: false, error: expect.objectContaining({ code: "disconnected" }) } },
      { type: "close-attachment", attempt: 1, outcome: "closed" },
    ]);
  });

  test("another window's attach replaces the first; the first one's close is stale", () => {
    const { state, effects } = run([attach(1, "c1"), start("r1"), attach(2, "c2"), { type: "attach.closed", attempt: 1 }]);
    expect(state.status === "attached" && state.connectionID).toBe("c2");
    expect(effects.slice(3)).toEqual([
      { type: "settle-request", requestID: "r1", settlement: { ok: false, error: expect.objectContaining({ code: "disconnected" }) } },
      { type: "close-attachment", attempt: 1, outcome: "replaced" },
      { type: "emit-control", control: { type: "attached", connectionID: "c2", version: 4 } },
    ]);
    // A result for the replaced connection is ignored.
    expect(run([{ type: "request.settled", connectionID: "c1", requestID: "r1", outcome: { type: "failure", code: "x", message: "y" } }], state).effects).toEqual([]);
  });

  test("disposing closes the attachment", () => {
    const { state, effects } = run([attach(1, "c1"), { type: "disposed" }]);
    expect(state).toEqual(DETACHED);
    expect(effects.at(-1)).toEqual({ type: "close-attachment", attempt: 1, outcome: "closed" });
  });
});

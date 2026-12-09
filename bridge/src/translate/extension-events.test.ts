import { expect, test } from "bun:test";
import { EventBus } from "../events";
import type { PiRpcEvent } from "../pi/index";
import { createExtensionEvents, extensionErrorToast, piExtensionEvent } from "./extension-events";

test("A recorded Pi extension turn forwards its widgets, title and custom message as pi.* events", async () => {
  const text = await Bun.file(new URL("./fixtures/pi-extension-turn.jsonl", import.meta.url)).text();
  // SAFETY: committed fixture lines are recorded Pi RPC events from a test extension, with the system prompt removed.
  const events = text.trim().split("\n").map(line => JSON.parse(line) as PiRpcEvent);
  expect(events.flatMap(event => piExtensionEvent("ses_fixture", event) ?? [])).toEqual([
    { type: "pi.widget", data: { sessionID: "ses_fixture", key: "seam", lines: ["seam widget: session started", "no turns yet"], placement: "aboveEditor" } },
    { type: "pi.widget", data: { sessionID: "ses_fixture", key: "seam-below", lines: ["below the editor"], placement: "belowEditor" } },
    {
      type: "pi.widget",
      data: {
        sessionID: "ses_fixture", key: "seam", placement: "aboveEditor",
        lines: ["seam widget from a Pi extension", "turns ended: 1", "at 2026-12-01T05:53:25.017Z"],
      },
    },
    { type: "pi.title", data: { sessionID: "ses_fixture", title: "pi seam - 1" } },
    {
      type: "pi.message",
      data: { sessionID: "ses_fixture", customType: "seam-note", content: "seam custom message", display: true, details: { turns: 1 } },
    },
  ]);
});

test("A widget without lines is forwarded as a clear", () => {
  const event: PiRpcEvent = { type: "extension_ui_request", id: "1", method: "setWidget", widgetKey: "seam", widgetLines: undefined };
  expect(piExtensionEvent("ses_x", event)).toEqual({
    type: "pi.widget", data: { sessionID: "ses_x", key: "seam", lines: null, placement: "aboveEditor" },
  });
});

const widget = (key: string, lines?: string[]): PiRpcEvent =>
  ({ type: "extension_ui_request", id: key, method: "setWidget", widgetKey: key, widgetLines: lines });
const title = (text: string): PiRpcEvent => ({ type: "extension_ui_request", id: text, method: "setTitle", title: text });

/** The `type` and `data` of the events a new connection receives up to `count`. */
async function connect(events: EventBus, count: number) {
  const reader = events.stream().body!.pipeThrough(new TextDecoderStream()).getReader();
  let text = "";
  while (text.split("\n\n").length <= count) text += (await reader.read()).value;
  await reader.cancel();
  return text.split("\n\n").slice(0, count).map(block => {
    const { type, data } = JSON.parse(block.slice("data: ".length));
    return { type, data };
  });
}

test("A new connection gets the current widgets and titles after server.connected, per session", async () => {
  const events = new EventBus();
  const extensions = createExtensionEvents(events);
  const pi = {};
  extensions.bind("ses_a", pi);
  extensions.forward("ses_a", widget("one", ["a1"]));
  extensions.forward("ses_a", widget("two", ["a2"]));
  extensions.forward("ses_a", widget("one", ["a1 again"]));
  extensions.forward("ses_a", title("first"));
  extensions.forward("ses_a", title("second"));
  extensions.bind("ses_b", {});
  extensions.forward("ses_b", widget("one", ["b1"]));

  expect(await connect(events, 5)).toEqual([
    { type: "server.connected", data: {} },
    { type: "pi.widget", data: { sessionID: "ses_a", key: "one", lines: ["a1 again"], placement: "aboveEditor" } },
    { type: "pi.widget", data: { sessionID: "ses_a", key: "two", lines: ["a2"], placement: "aboveEditor" } },
    { type: "pi.title", data: { sessionID: "ses_a", title: "second" } },
    { type: "pi.widget", data: { sessionID: "ses_b", key: "one", lines: ["b1"], placement: "aboveEditor" } },
  ]);

  extensions.forward("ses_a", widget("one"));
  extensions.bind("ses_a", pi);
  extensions.drop("ses_b");
  expect(await connect(events, 3)).toEqual([
    { type: "server.connected", data: {} },
    { type: "pi.widget", data: { sessionID: "ses_a", key: "two", lines: ["a2"], placement: "aboveEditor" } },
    { type: "pi.title", data: { sessionID: "ses_a", title: "second" } },
  ]);
});

test("A session's new Pi process clears the widgets of the one before it", async () => {
  const events = new EventBus();
  const extensions = createExtensionEvents(events);
  extensions.bind("ses_a", {});
  extensions.forward("ses_a", widget("old", ["from the evicted process"]));
  extensions.forward("ses_a", title("old title"));
  const live = connect(events, 5);
  await Bun.sleep(0);
  extensions.bind("ses_a", {});
  extensions.forward("ses_a", widget("new", ["from the new process"]));

  expect((await live).slice(3)).toEqual([
    { type: "pi.widget", data: { sessionID: "ses_a", key: "old", lines: null, placement: "aboveEditor" } },
    { type: "pi.widget", data: { sessionID: "ses_a", key: "new", lines: ["from the new process"], placement: "aboveEditor" } },
  ]);
  expect(await connect(events, 2)).toEqual([
    { type: "server.connected", data: {} },
    { type: "pi.widget", data: { sessionID: "ses_a", key: "new", lines: ["from the new process"], placement: "aboveEditor" } },
  ]);
});

test("Custom messages are forwarded live but not replayed", async () => {
  const events = new EventBus();
  const extensions = createExtensionEvents(events);
  extensions.bind("ses_a", {});
  extensions.forward("ses_a", {
    type: "message_end",
    message: { role: "custom", customType: "note", content: "hi", display: true, details: undefined, timestamp: 0 },
  });
  extensions.forward("ses_a", widget("w", ["kept"]));
  expect((await connect(events, 2)).map(event => event.type)).toEqual(["server.connected", "pi.widget"]);
});

test("An extension's editor text replaces the composer's as pi.editor.set, and is not replayed", async () => {
  const event: PiRpcEvent = { type: "extension_ui_request", id: "e1", method: "set_editor_text", text: "/review src/\nwith care" };
  expect(piExtensionEvent("ses_x", event)).toEqual({ type: "pi.editor.set", data: { sessionID: "ses_x", text: "/review src/\nwith care" } });

  const events = new EventBus();
  const published: unknown[] = [];
  events.publishExtension = (type, data) => void published.push({ type, data });
  const extensions = createExtensionEvents(events);
  extensions.bind("ses_x", {});
  extensions.forward("ses_x", event);
  expect(published).toEqual([{ type: "pi.editor.set", data: { sessionID: "ses_x", text: "/review src/\nwith care" } }]);
  expect(await connect(events, 1)).toEqual([{ type: "server.connected", data: {} }]);
});

test("An extension error becomes an error toast naming the extension and the event it handled", () => {
  expect(extensionErrorToast({ type: "extension_error", extensionPath: "/home/u/.pi/agent/extensions/worktrees.ts", event: "command:worktrees", error: "git is missing" }))
    .toEqual({ message: "Pi extension worktrees.ts failed in command:worktrees: git is missing", variant: "error" });
});

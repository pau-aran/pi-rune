// Pi extension output as namespaced `pi.*` events on `/api/event` (docs/extensions.md).
// The bridge forwards what an extension sent and keeps the latest widgets and title per session,
// which it replays to each new `/api/event` connection.

import { basename } from "node:path";
import type { CustomMessageEntry } from "@earendil-works/pi-coding-agent";
import type { EventBus, EventData } from "../events";
import type { PiExtensionErrorEvent, PiRpcEvent } from "../pi/index";

/** `pi.widget`: an extension set (`lines`) or cleared (`null`) the widget under `key`. */
export type PiWidgetEvent = {
  type: "pi.widget";
  data: { sessionID: string; key: string; lines: string[] | null; placement: "aboveEditor" | "belowEditor" };
};

/** `pi.title`: an extension set the session's terminal title. */
export type PiTitleEvent = { type: "pi.title"; data: { sessionID: string; title: string } };

/** `pi.message`: an extension added a `CustomMessage` to the session. */
export type PiMessageEvent = {
  type: "pi.message";
  data: { sessionID: string; customType: string; content: CustomMessageEntry["content"]; display: boolean; details: unknown };
};

/** `pi.editor.set`: an extension replaced the composer's text (`ctx.ui.setEditorText`). */
export type PiEditorEvent = { type: "pi.editor.set"; data: { sessionID: string; text: string } };

/** One forwarded extension event. */
export type PiExtensionEvent = PiWidgetEvent | PiTitleEvent | PiMessageEvent | PiEditorEvent;

/**
 * The error toast for an extension that threw, naming the extension file and the event it handled.
 * plugins/pi-toast/init.js shows only `message`.
 */
export function extensionErrorToast(event: PiExtensionErrorEvent): EventData<"tui.toast.show"> {
  return { message: `Pi extension ${basename(event.extensionPath)} failed in ${event.event}: ${event.error}`, variant: "error" };
}

/** The `pi.*` event for a Pi RPC event, or nothing when it is not extension output this seam forwards. */
export function piExtensionEvent(sessionID: string, event: PiRpcEvent): PiExtensionEvent | undefined {
  if (event.type === "extension_ui_request" && event.method === "setWidget") {
    const { widgetKey: key, widgetLines, widgetPlacement } = event;
    return { type: "pi.widget", data: { sessionID, key, lines: widgetLines ?? null, placement: widgetPlacement ?? "aboveEditor" } };
  }
  if (event.type === "extension_ui_request" && event.method === "setTitle") {
    return { type: "pi.title", data: { sessionID, title: event.title } };
  }
  if (event.type === "extension_ui_request" && event.method === "set_editor_text") {
    return { type: "pi.editor.set", data: { sessionID, text: event.text } };
  }
  if (event.type === "message_end" && event.message.role === "custom") {
    const { customType, content, display, details } = event.message;
    return { type: "pi.message", data: { sessionID, customType, content, display, details: details ?? null } };
  }
}

/** The extension state of one Pi process: what a newly connected client is sent. */
type SessionState = { process: object; widgets: Map<string, PiWidgetEvent>; title?: PiTitleEvent };

/** Forward Pi extension output as `pi.*` events and replay the current widgets and titles on each connection. */
export function createExtensionEvents(events: EventBus) {
  const sessions = new Map<string, SessionState>();
  events.replayOnConnect(() => [...sessions.values()].flatMap(state => [...state.widgets.values(), ...(state.title ? [state.title] : [])]));

  /** Note the Pi process behind a session's events. A new process starts with no widgets, as Pi's TUI does on rebind. */
  function bind(sessionID: string, process: object) {
    const state = sessions.get(sessionID);
    if (state?.process === process) return;
    for (const key of state?.widgets.keys() ?? []) {
      events.publishExtension("pi.widget", { sessionID, key, lines: null, placement: "aboveEditor" } satisfies PiWidgetEvent["data"]);
    }
    sessions.set(sessionID, { process, widgets: new Map() });
  }

  /** Publish the `pi.*` event for a Pi event, if any, and keep it when it is state. */
  function forward(sessionID: string, event: PiRpcEvent) {
    const extension = piExtensionEvent(sessionID, event);
    if (!extension) return;
    const state = sessions.get(sessionID);
    if (state && extension.type === "pi.widget") {
      if (extension.data.lines) state.widgets.set(extension.data.key, extension);
      else state.widgets.delete(extension.data.key);
    }
    if (state && extension.type === "pi.title") state.title = extension;
    events.publishExtension(extension.type, extension.data);
  }

  return { bind, forward, drop: (sessionID: string) => void sessions.delete(sessionID) };
}

import { randomUUID } from "node:crypto";
import type { RpcExtensionUIRequest, RpcExtensionUIResponse } from "@earendil-works/pi-coding-agent";
import type { EventBus } from "../events";
import type { components } from "../opencode-api";
import type { PiRpc } from "../pi/index";

type Schemas = components["schemas"];
type Form = Schemas["Form.Info"];
type DialogRequest = Extract<RpcExtensionUIRequest, { method: "select" | "confirm" | "input" | "editor" }>;
type ExtensionEvent = Extract<RpcExtensionUIRequest, { method: "setWidget" | "setTitle" | "set_editor_text" }>;
type DialogPeer = Pick<PiRpc, "exited" | "sendExtensionUIResponse">;
type Location = { directory: string };
type DialogState =
  | { type: "created"; form: Form; request: DialogRequest }
  | { type: "answered"; response: RpcExtensionUIResponse; answer: Schemas["Form.Answer"] }
  | { type: "cancelled"; response: RpcExtensionUIResponse };
type DialogEvent = { type: "reply"; value: unknown } | { type: "cancel" };

const answerKey = "answer";

function dialogField(request: DialogRequest): Schemas["Form.Field"] {
  const base = { key: answerKey, title: request.title, required: true };
  switch (request.method) {
    case "select": return { ...base, type: "string", custom: false, options: request.options.map(value => ({ value, label: value })) };
    case "confirm":
      // The question dock displays the description instead of the title when both are present.
      return { ...base, type: "boolean", description: request.message ? `${request.title}\n${request.message}` : undefined };
    case "input": return { ...base, type: "string", placeholder: request.placeholder };
    case "editor": return { ...base, type: "string", default: request.prefill };
  }
}

function parseDialogValue(request: DialogRequest, value: unknown) {
  if (request.method === "confirm") return typeof value === "boolean" ? { confirmed: value } : undefined;
  if (typeof value !== "string") return;
  if (request.method === "select" && !request.options.includes(value)) return;
  return { value };
}

function stepDialog(state: Extract<DialogState, { type: "created" }>, event: DialogEvent): Exclude<DialogState, { type: "created" }> | undefined {
  const frame = { type: "extension_ui_response", id: state.request.id } as const;
  if (event.type === "cancel") return { type: "cancelled", response: { ...frame, cancelled: true } };
  const parsed = parseDialogValue(state.request, event.value);
  if (!parsed) return;
  return {
    type: "answered", response: { ...frame, ...parsed },
    answer: { [answerKey]: parsed.confirmed ?? parsed.value },
  };
}

/**
 * The person's approval for a write a run asked for (`runtime.ts` `approval`): `signal` aborts when
 * that run stops or finishes, and `ask` then answers false without opening a form.
 */
export type Approval = {
  signal: AbortSignal;
  ask: (prompt: { title: string; message: string; timeout: number }, signal: AbortSignal) => Promise<boolean>;
};

type PendingDialog = { state: DialogState; rpc: DialogPeer; location?: Location; timer?: ReturnType<typeof setTimeout> };

/** Translate Pi extension UI requests and settle each live session form once. */
export function createExtensionUI(
  events: EventBus,
  forwardExtensionEvent?: (sessionID: string, request: ExtensionEvent) => void,
  onFormChange?: (sessionID: string, delta: "opened" | "closed") => void,
) {
  const pending = new Map<string, PendingDialog>();
  const observedPeers = new WeakSet<DialogPeer>();

  function onExtensionUIRequest(sessionID: string, rpc: DialogPeer, request: RpcExtensionUIRequest, location?: Location) {
    switch (request.method) {
      case "notify":
        // packages/tui/src/app.tsx: the official toast event is scoped by directory.
        events.publish("tui.toast.show", { message: request.message, variant: request.notifyType ?? "info" }, undefined, location);
        return;
      case "setStatus": return;
      case "setWidget":
      case "setTitle":
      case "set_editor_text": return forwardExtensionEvent?.(sessionID, request);
      default: createDialog(sessionID, rpc, request, location);
    }
  }

  function createDialog(sessionID: string, rpc: DialogPeer, request: DialogRequest, location?: Location) {
    const id = `frm_${request.id}`;
    if (pending.has(id)) return;
    const form: Form = { id, sessionID, title: request.title, fields: [dialogField(request)] };
    const dialog: PendingDialog = { state: { type: "created", form, request }, rpc, location };
    if ("timeout" in request && request.timeout) {
      dialog.timer = setTimeout(() => settleDialog(sessionID, id, { type: "cancel" }), request.timeout);
      dialog.timer.unref();
    }
    pending.set(id, dialog);
    onFormChange?.(sessionID, "opened");
    if (!observedPeers.has(rpc)) {
      observedPeers.add(rpc);
      void rpc.exited.then(() => cancelSessionForms(sessionID, rpc));
    }
    // packages/server/src/handlers/session.ts: list and form.created share the same form info.
    events.publish("form.created", { form }, undefined, location);
  }

  function settleDialog(sessionID: string, id: string, event: DialogEvent) {
    const dialog = pending.get(id);
    if (dialog?.state.type !== "created" || dialog.state.form.sessionID !== sessionID) return "not-found";
    const state = stepDialog(dialog.state, event);
    if (!state) return "invalid-answer";
    dialog.state = state;
    pending.delete(id);
    clearTimeout(dialog.timer);
    onFormChange?.(sessionID, "closed");
    if (state.type === "answered") events.publish("form.replied", { id, sessionID, answer: state.answer }, undefined, dialog.location);
    else events.publish("form.cancelled", { id, sessionID }, undefined, dialog.location);
    // Exit can make the pipe unwritable; the form is still removed and the response is never retried.
    void dialog.rpc.sendExtensionUIResponse(state.response).catch(() => {
      console.error(`Pi extension UI response could not be sent for ${id}`);
    });
    return "settled";
  }

  /**
   * Ask the person a yes/no question in the session's form dock on the bridge's own behalf, not Pi's:
   * only Daisy Bloom's form reply (behind the bridge's password) answers it. Resolves false when the
   * form is dismissed, times out, the session stops or `signal` aborts.
   */
  function confirm(sessionID: string, prompt: { title: string; message: string; timeout: number }, location: Location, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const aborted = Promise.withResolvers<undefined>();
    const peer: DialogPeer = {
      exited: aborted.promise,
      sendExtensionUIResponse: async (response) => resolve("confirmed" in response && response.confirmed),
    };
    createDialog(sessionID, peer, { type: "extension_ui_request", id: `daisy-bloom-${randomUUID()}`, method: "confirm", ...prompt }, location);
    signal.addEventListener("abort", () => aborted.resolve(undefined), { once: true });
    return promise;
  }

  function cancelSessionForms(sessionID: string, rpc?: DialogPeer) {
    for (const [id, dialog] of pending) {
      if (rpc === undefined || dialog.rpc === rpc) settleDialog(sessionID, id, { type: "cancel" });
    }
  }

  return {
    onExtensionUIRequest,
    pendingForms: (sessionID: string) => [...pending.values()].flatMap(({ state }) =>
      state.type === "created" && state.form.sessionID === sessionID ? [state.form] : []),
    replyForm: (sessionID: string, id: string, answer: Record<string, unknown>) =>
      settleDialog(sessionID, id, { type: "reply", value: answer[answerKey] }),
    cancelForm: (sessionID: string, id: string) => settleDialog(sessionID, id, { type: "cancel" }),
    confirm,
    cancelSessionForms,
  };
}

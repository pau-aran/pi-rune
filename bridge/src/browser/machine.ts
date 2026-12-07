// One session's browser attachment and its in-flight commands, after upstream's
// `packages/plugin-browser/src/machine.ts`. The bridge has no permission system, so the grant
// upstream syncs before `attached` is skipped: an attach is attached at once.

/** `Browser.REQUEST_TIMEOUT_MS`: how long a dispatched command may run before it is cancelled. */
export const REQUEST_TIMEOUT_MS = 60_000;

/** `Browser.Tab`, as the desktop publishes it. */
export type BrowserTab = {
  id: string;
  url: string;
  title: string;
  loading: boolean;
  loadError?: string;
  canGoBack: boolean;
  canGoForward: boolean;
  generation: number;
};
/** `Browser.State`. */
export type BrowserTabs = { tabs: BrowserTab[]; focusedTabID: string | null };
/** `Browser.File`, base64 on the wire. */
export type BrowserFile = { id: string; name: string; mime: string; data: string };
/** `Browser.Command`, fetched by the desktop with `command`. */
export type BrowserCommand = {
  action: Record<string, unknown> & { type: string };
  generation?: number;
  files: BrowserFile[];
};
/** `Browser.Result`. */
export type BrowserResult = { value: unknown; files: BrowserFile[] };
/** `Browser.Outcome`, reported by the desktop with `result`. */
export type BrowserOutcome =
  | { type: "success"; result: BrowserResult }
  | { type: "failure"; code: string; message: string };
/** `Browser.Control`, sent on `/api/event` as `rpc.experimental.browser.control`. */
export type BrowserControl =
  | { type: "attached"; connectionID: string; version: 4 }
  | { type: "command"; connectionID: string; requestID: string }
  | { type: "cancel"; connectionID: string; requestID: string };

/** A tool's failure: the model-facing message and, from the desktop, its failure code. */
export type BrowserFailure = { message: string; code?: string };
export type Settlement = { ok: true; result: BrowserResult } | { ok: false; error: BrowserFailure };

/**
 * - `detached`: no desktop holds the session's browser; tool calls fail with no action run.
 * - `attached`: the desktop's held `attach` call is `attempt`; `pending` are the commands it was told about.
 */
export type Attachment =
  | { status: "detached" }
  | {
    status: "attached";
    attempt: number;
    connectionID: string;
    tabs: BrowserTabs;
    pending: ReadonlyMap<string, BrowserCommand>;
  };

type Request = { connectionID: string; requestID: string };

export type AttachmentEvent =
  | { type: "attach.started"; attempt: number; connectionID: string }
  /** The desktop's `attach` call ended (detach, disconnect, or replaced by another window's). */
  | { type: "attach.closed"; attempt: number }
  | { type: "state.updated"; connectionID: string; tabs: BrowserTabs }
  | ({ type: "request.started"; command: BrowserCommand } & Request)
  | ({ type: "request.settled"; outcome: BrowserOutcome } & Request)
  /** The request's timer fired. */
  | ({ type: "request.timed-out" } & Request)
  /** The tool call that started the request was aborted. */
  | ({ type: "request.cancelled" } & Request)
  /** The bridge is shutting down. */
  | { type: "disposed" };

export type AttachmentEffect =
  /** End the held `attach` call `attempt` with its output. */
  | { type: "close-attachment"; attempt: number; outcome: "closed" | "replaced" }
  | { type: "emit-control"; control: BrowserControl }
  /** Start the timer that delivers `request.timed-out` for this request. */
  | ({ type: "start-timer"; ms: number } & Request)
  /** Answer the waiting tool call and drop its timer. */
  | { type: "settle-request"; requestID: string; settlement: Settlement };

export type AttachmentTransition = { state: Attachment; effects: AttachmentEffect[] };

export const DETACHED: Attachment = { status: "detached" };

export function stepAttachment(state: Attachment, event: AttachmentEvent): AttachmentTransition {
  const unchanged = { state, effects: [] };
  switch (event.type) {
    case "attach.started": {
      // A second window takes the session over; the first one's commands may have run.
      const effects: AttachmentEffect[] = state.status === "attached"
        ? [...failPending(state.pending), { type: "close-attachment", attempt: state.attempt, outcome: "replaced" }]
        : [];
      return {
        state: { status: "attached", attempt: event.attempt, connectionID: event.connectionID, tabs: { tabs: [], focusedTabID: null }, pending: new Map() },
        effects: [...effects, { type: "emit-control", control: { type: "attached", connectionID: event.connectionID, version: 4 } }],
      };
    }
    case "attach.closed":
      if (state.status !== "attached" || state.attempt !== event.attempt) return unchanged;
      return { state: DETACHED, effects: [...failPending(state.pending), { type: "close-attachment", attempt: state.attempt, outcome: "closed" }] };
    case "disposed":
      if (state.status !== "attached") return unchanged;
      return { state: DETACHED, effects: [...failPending(state.pending), { type: "close-attachment", attempt: state.attempt, outcome: "closed" }] };
    case "state.updated":
      if (state.status !== "attached" || state.connectionID !== event.connectionID) return unchanged;
      return { state: { ...state, tabs: event.tabs }, effects: [] };
    case "request.started":
      // A request whose attachment closed or was replaced after the tool picked it was never sent.
      if (state.status !== "attached" || state.connectionID !== event.connectionID) {
        return { state, effects: [{ type: "settle-request", requestID: event.requestID, settlement: { ok: false, error: disconnectedBeforeDispatch() } }] };
      }
      if (state.pending.has(event.requestID)) return unchanged;
      return {
        state: { ...state, pending: new Map(state.pending).set(event.requestID, event.command) },
        effects: [
          { type: "emit-control", control: { type: "command", connectionID: state.connectionID, requestID: event.requestID } },
          { type: "start-timer", connectionID: state.connectionID, requestID: event.requestID, ms: REQUEST_TIMEOUT_MS },
        ],
      };
    case "request.settled":
    case "request.timed-out":
    case "request.cancelled": {
      if (state.status !== "attached" || state.connectionID !== event.connectionID) return unchanged;
      const command = state.pending.get(event.requestID);
      if (!command) return unchanged;
      const pending = new Map(state.pending);
      pending.delete(event.requestID);
      return { state: { ...state, pending }, effects: settle(state.connectionID, event, command) };
    }
  }
}

/** The session's attachment for a tool call, or the error the call returns. */
export function selectConnection(state: Attachment): { ok: true; connectionID: string; tabs: BrowserTabs } | { ok: false; error: BrowserFailure } {
  if (state.status === "detached") {
    return {
      ok: false,
      error: {
        code: "not_attached",
        message: "[browser.not_attached] No browser is attached to this session. Open a browser tab in this session in Daisy Bloom first. No action ran. Continue without the browser; retry only after it attaches.",
      },
    };
  }
  return { ok: true, connectionID: state.connectionID, tabs: state.tabs };
}

function settle(
  connectionID: string,
  event: Extract<AttachmentEvent, { type: "request.settled" | "request.timed-out" | "request.cancelled" }>,
  command: BrowserCommand,
): AttachmentEffect[] {
  const cancel: AttachmentEffect = { type: "emit-control", control: { type: "cancel", connectionID, requestID: event.requestID } };
  const answer = (settlement: Settlement): AttachmentEffect => ({ type: "settle-request", requestID: event.requestID, settlement });
  // The aborted caller no longer waits; only the desktop needs to stop.
  if (event.type === "request.cancelled") return [answer({ ok: false, error: { code: "cancelled", message: "Browser request was cancelled." } }), cancel];
  if (event.type === "request.timed-out") return [answer({ ok: false, error: timedOut(command.action.type) }), cancel];
  if (event.outcome.type === "success") return [answer({ ok: true, result: event.outcome.result })];
  // The code stays readable apart from the message, so the tool acts on it without parsing text.
  return [answer({ ok: false, error: { message: `[browser.${event.outcome.code}] ${event.outcome.message}`, code: event.outcome.code } })];
}

function failPending(pending: ReadonlyMap<string, BrowserCommand>): AttachmentEffect[] {
  return [...pending.keys()].map((requestID) => ({
    type: "settle-request",
    requestID,
    settlement: { ok: false, error: disconnectedAfterDispatch() },
  }));
}

function disconnectedBeforeDispatch(): BrowserFailure {
  return {
    code: "disconnected",
    message: "[browser.disconnected] The desktop app disconnected before this action was sent; no action ran. Call browser.tabs.list({}) to check whether it has reconnected before you try again.",
  };
}

function disconnectedAfterDispatch(): BrowserFailure {
  return {
    code: "disconnected",
    message: "[browser.disconnected] The desktop app disconnected while this action ran; the action may already have run. Once browser.tabs.list({}) succeeds again, inspect the tab with browser.snapshot({tabID}) before you repeat a click, submission, upload, or evaluation.",
  };
}

function timedOut(action: string): BrowserFailure {
  return {
    code: "timeout",
    message: `[browser.timeout] browser.${action} did not finish within ${REQUEST_TIMEOUT_MS / 1000} seconds; its outcome is unknown. Check the desktop connection, call browser.tabs.list({}), and inspect the tab or browser.files.list({tabID}) for completed work. Do not blindly repeat a mutating action or start another recording.`,
  };
}

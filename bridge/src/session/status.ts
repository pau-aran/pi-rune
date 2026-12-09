/** Settlement outcome for a completed Pi session run. */
export type SessionRunOutcome = "succeeded" | "interrupted" | "failed";

/** Public live lifecycle state name for a Pi session (matches Herdr's agent states). */
export type SessionStatusName = "idle" | "working" | "blocked" | "done";

type ResumableLifecycleState =
  | { readonly type: "idle" }
  | { readonly type: "working"; readonly startedAt: number }
  | { readonly type: "done"; readonly outcome: SessionRunOutcome; readonly completedAt: number };

/** Explicit per-session lifecycle state machine. */
export type SessionLifecycleState =
  | ResumableLifecycleState
  | {
      readonly type: "blocked";
      readonly formCount: number;
      readonly resume: ResumableLifecycleState;
    };

/** Events that advance a session's lifecycle state. */
export type SessionLifecycleEvent =
  | { readonly type: "run-started"; readonly now: number }
  | { readonly type: "run-finished"; readonly outcome: SessionRunOutcome; readonly now: number }
  | { readonly type: "form-opened" }
  | { readonly type: "form-closed" }
  | { readonly type: "viewed"; readonly at: number }
  | { readonly type: "reset" };

/** Serialized live status snapshot exposed on bridge control routes. */
export type SessionStatusSnapshot = {
  readonly status: SessionStatusName;
  readonly unseen: boolean;
  readonly pendingForms: number;
  readonly outcome?: SessionRunOutcome;
  readonly startedAt?: number;
  readonly completedAt?: number;
};

/** Default settled states waited on by `session wait` and `session prompt --wait`. */
export const DEFAULT_SETTLED_STATUSES: ReadonlySet<SessionStatusName> = new Set(["idle", "done", "blocked"]);

/** All valid lifecycle state names accepted by `--until` and status filters. */
export const SESSION_STATUS_NAMES: readonly SessionStatusName[] = ["idle", "working", "blocked", "done"];

/** Advance one session's lifecycle state machine without side effects. */
export function stepSessionLifecycle(state: SessionLifecycleState, event: SessionLifecycleEvent): SessionLifecycleState {
  switch (event.type) {
    case "run-started":
      if (state.type === "working") return state;
      if (state.type === "blocked") {
        return { ...state, resume: { type: "working", startedAt: event.now } };
      }
      return { type: "working", startedAt: event.now };

    case "run-finished":
      if (state.type === "blocked") {
        return { ...state, resume: { type: "done", outcome: event.outcome, completedAt: event.now } };
      }
      return { type: "done", outcome: event.outcome, completedAt: event.now };

    case "form-opened":
      if (state.type === "blocked") {
        return { ...state, formCount: state.formCount + 1 };
      }
      return { type: "blocked", formCount: 1, resume: state };

    case "form-closed":
      if (state.type !== "blocked") return state;
      if (state.formCount > 1) return { ...state, formCount: state.formCount - 1 };
      return state.resume;

    case "viewed":
      if (state.type === "done") {
        return event.at >= state.completedAt ? { type: "idle" } : state;
      }
      if (state.type === "blocked" && state.resume.type === "done" && event.at >= state.resume.completedAt) {
        return { ...state, resume: { type: "idle" } };
      }
      return state;

    case "reset":
      return { type: "idle" };
  }
}

/** Derive an initial lifecycle state for a saved session loaded after bridge restart. */
export function initialSessionLifecycle(info: {
  readonly time: { readonly idle?: number; readonly viewed?: number };
  readonly outcome?: SessionRunOutcome;
}): SessionLifecycleState {
  const { idle, viewed } = info.time;
  if (idle !== undefined && (viewed === undefined || idle > viewed)) {
    return { type: "done", outcome: info.outcome ?? "succeeded", completedAt: idle };
  }
  return { type: "idle" };
}

/** Project the explicit lifecycle state into a JSON-friendly status snapshot. */
export function projectSessionStatus(state: SessionLifecycleState): SessionStatusSnapshot {
  switch (state.type) {
    case "idle":
      return { status: "idle", unseen: false, pendingForms: 0 };
    case "working":
      return { status: "working", unseen: false, pendingForms: 0, startedAt: state.startedAt };
    case "done":
      return {
        status: "done",
        unseen: true,
        pendingForms: 0,
        outcome: state.outcome,
        completedAt: state.completedAt,
      };
    case "blocked":
      return {
        status: "blocked",
        unseen: state.resume.type === "done",
        pendingForms: state.formCount,
        ...(state.resume.type === "working" ? { startedAt: state.resume.startedAt } : {}),
        ...(state.resume.type === "done" ? { outcome: state.resume.outcome, completedAt: state.resume.completedAt } : {}),
      };
  }
}

/** Parse a comma-separated or array list of status names, returning undefined if any value is invalid. */
export function parseSessionStatusFilter(values: readonly string[]): Set<SessionStatusName> | undefined {
  const out = new Set<SessionStatusName>();
  for (const raw of values) {
    for (const part of raw.split(",")) {
      const name = part.trim();
      if (!name) continue;
      if (name !== "idle" && name !== "working" && name !== "blocked" && name !== "done") return undefined;
      out.add(name);
    }
  }
  return out.size > 0 ? out : undefined;
}

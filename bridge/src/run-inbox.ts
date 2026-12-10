import type { components } from "./opencode-api";
import type { SessionRunOutcome } from "./session/status";

type InboxUser = components["schemas"]["Session.Inbox.User"];

/**
 * Where one undelivered user input of a run stands:
 * - `prompt`: the run's own prompt, sent with Pi's `prompt` command.
 * - `waiting`: a steer not sent to Pi yet, because Pi is starting, stopping or settling.
 * - `sent`: a steer Pi took with its `steer` command; Pi delivers it before its next model call. A
 *   queued input (`delivery: "queue"`) is sent with `follow_up` instead, and Pi delivers it once the
 *   agent would otherwise stop, after every steer.
 */
export type PendingInput = { readonly item: InboxUser; readonly phase: "prompt" | "waiting" | "sent" };

/** A run's undelivered user inputs, in the order Pi delivers them. */
export type RunInbox = readonly PendingInput[];

/** Events that advance a run's inbox. */
export type RunInboxEvent =
  | { readonly type: "steered"; readonly item: InboxUser; readonly piRunning: boolean }
  | { readonly type: "pi-running" }
  | { readonly type: "user-message-started"; readonly key: string }
  | { readonly type: "steer-dropped"; readonly inboxID: string }
  | { readonly type: "settled"; readonly outcome: SessionRunOutcome };

/** Work the runtime does after a transition. */
export type RunInboxEffect =
  | { readonly type: "enqueued"; readonly item: InboxUser }
  | { readonly type: "send-steer"; readonly item: InboxUser }
  | { readonly type: "delivered"; readonly item: InboxUser; readonly key: string; readonly prompt: boolean }
  | { readonly type: "cancelled"; readonly item: InboxUser }
  | { readonly type: "clear-pi-queue" }
  | { readonly type: "resubmit"; readonly items: readonly InboxUser[] };

/** The inbox of a run that starts with `prompt`. */
export function initialRunInbox(prompt: InboxUser): RunInbox {
  return [{ item: prompt, phase: "prompt" }];
}

/**
 * Advance one run's inbox without side effects.
 *
 * packages/core/src/session/inbox.ts: a steer is delivered before the agent's next model call, even
 * mid-work; Pi's `steer` command does the same. Pi delivers one steer per finished turn, in order,
 * so the next user message Pi starts is the oldest input it was given.
 */
export function stepRunInbox(inbox: RunInbox, event: RunInboxEvent): { inbox: RunInbox; effects: RunInboxEffect[] } {
  switch (event.type) {
    case "steered": {
      const phase = event.piRunning ? "sent" : "waiting";
      const effects: RunInboxEffect[] = [{ type: "enqueued", item: event.item }];
      if (phase === "sent") effects.push({ type: "send-steer", item: event.item });
      return { inbox: [...inbox, { item: event.item, phase }], effects };
    }

    case "pi-running":
      return {
        inbox: inbox.map(input => input.phase === "waiting" ? { ...input, phase: "sent" } : input),
        effects: inbox.flatMap(input => input.phase === "waiting" ? [{ type: "send-steer", item: input.item } as const] : []),
      };

    case "user-message-started": {
      // Pi delivers its prompt first, then steers in order, then follow-ups in order.
      const next = inbox.find(input => input.phase === "prompt")
        ?? inbox.find(input => input.phase === "sent" && input.item.delivery !== "queue")
        ?? inbox.find(input => input.phase === "sent");
      // A user message with no input given to Pi comes from an extension, not from this inbox.
      if (!next) return { inbox, effects: [] };
      return { inbox: inbox.filter(input => input !== next), effects: [{ type: "delivered", item: next.item, key: event.key, prompt: next.phase === "prompt" }] };
    }

    case "steer-dropped": {
      const dropped = inbox.find(input => input.phase === "sent" && input.item.id === event.inboxID);
      if (!dropped) return { inbox, effects: [] };
      return { inbox: inbox.filter(input => input !== dropped), effects: [{ type: "cancelled", item: dropped.item }] };
    }

    case "settled":
      return { inbox: [], effects: settle(inbox, event.outcome) };
  }
}

// Pi can settle just before a steer reaches it, and keeps that steer queued for its next run, so the
// bridge clears Pi's queue and starts a run for it. On a stop or failure, steers Pi already held are
// cancelled: official claims pending wakes on interrupt (packages/core/src/session/run-coordinator.ts)
// and has no Pi queue to outlive the run. Steers sent after the stop began still run.
function settle(inbox: RunInbox, outcome: SessionRunOutcome): RunInboxEffect[] {
  const steers = inbox.filter(input => input.phase !== "prompt");
  const carried = steers.filter(input => input.phase === "waiting" || outcome === "succeeded").map(input => input.item);
  const cancelled = steers.filter(input => input.phase === "sent" && outcome !== "succeeded").map(input => input.item);
  const effects: RunInboxEffect[] = [];
  if (steers.some(input => input.phase === "sent")) effects.push({ type: "clear-pi-queue" });
  for (const item of cancelled) effects.push({ type: "cancelled", item });
  if (carried.length) effects.push({ type: "resubmit", items: carried });
  return effects;
}

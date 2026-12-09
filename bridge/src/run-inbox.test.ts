import { describe, expect, test } from "bun:test";
import type { components } from "./opencode-api";
import { initialRunInbox, stepRunInbox, type RunInbox } from "./run-inbox";

type InboxUser = components["schemas"]["Session.Inbox.User"];

function input(id: string, delivery: InboxUser["delivery"] = "steer"): InboxUser {
  return { id, sessionID: "ses_1", time: { created: 1 }, type: "user", payload: { text: id }, delivery };
}

function delivered(inbox: RunInbox, key: string) {
  const { inbox: next, effects } = stepRunInbox(inbox, { type: "user-message-started", key });
  const effect = effects[0];
  return { inbox: next, id: effect?.type === "delivered" ? effect.item.id : undefined };
}

describe("run inbox", () => {
  test("a queued input is sent to Pi as soon as Pi runs, like a steer", () => {
    let inbox = initialRunInbox(input("prompt"));
    inbox = stepRunInbox(inbox, { type: "steered", item: input("queued", "queue"), piRunning: false }).inbox;
    const { effects } = stepRunInbox(inbox, { type: "pi-running" });
    expect(effects).toEqual([{ type: "send-steer", item: input("queued", "queue") }]);
  });

  test("Pi delivers the prompt, then steers, then queued follow-ups", () => {
    let inbox = initialRunInbox(input("prompt"));
    inbox = stepRunInbox(inbox, { type: "pi-running" }).inbox;
    for (const item of [input("q1", "queue"), input("s1"), input("q2", "queue"), input("s2")]) {
      inbox = stepRunInbox(inbox, { type: "steered", item, piRunning: true }).inbox;
    }
    const order: (string | undefined)[] = [];
    for (let i = 0; i < 5; i++) {
      const step = delivered(inbox, `user:${i}`);
      inbox = step.inbox;
      order.push(step.id);
    }
    expect(order).toEqual(["prompt", "s1", "s2", "q1", "q2"]);
    expect(delivered(inbox, "user:extension").id).toBeUndefined();
  });

  test("a queued input not yet sent is carried to the next run when Pi settles", () => {
    let inbox = initialRunInbox(input("prompt"));
    inbox = stepRunInbox(inbox, { type: "steered", item: input("queued", "queue"), piRunning: false }).inbox;
    inbox = delivered(inbox, "user:0").inbox;
    const { effects } = stepRunInbox(inbox, { type: "settled", outcome: "interrupted" });
    expect(effects).toEqual([{ type: "resubmit", items: [input("queued", "queue")] }]);
  });
});

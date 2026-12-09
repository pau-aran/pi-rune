import { expect, test } from "bun:test";
import type { CustomMessageEntry, JsonAgentSessionEvent, SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import { openCodeUsage, toOpenCodeMessages } from "./session/history";
import { stepSessionStream, type TranslatedSessionEvent } from "./session/stream";

async function replayPiTurn(fixture: string) {
  const text = await Bun.file(new URL(`./fixtures/${fixture}`, import.meta.url)).text();
  const sessionID = "ses_fixture";
  let { state, events } = stepSessionStream({ type: "idle" }, sessionID, { type: "admitted", usage: openCodeUsage() });
  let assistant = 0;
  const entries: SessionMessageEntry[] = [];
  for (const [index, line] of text.trim().split("\n").entries()) {
    // SAFETY: committed fixture lines are recorded Pi JSON events, with non-transcript data removed.
    const event = JSON.parse(line) as JsonAgentSessionEvent;
    if (event.type === "message_start" && event.message.role === "assistant") assistant += 1;
    if (event.type === "message_end") entries.push({
      type: "message", id: `${index}`, parentId: entries.at(-1)?.id ?? null,
      timestamp: new Date(event.message.timestamp).toISOString(), message: event.message,
    });
    const next = stepSessionStream(state, sessionID, { type: "pi", event, now: index, nextAssistantID: `msg_${assistant}` });
    state = next.state;
    events.push(...next.events);
  }
  return { events, entries };
}

function milestones(events: TranslatedSessionEvent[]) {
  return events.filter(event => !event.type.endsWith(".delta")).map(event => event.type);
}

test("Pi tool turn preserves Rune's input, execution, result, and follow-on step order", async () => {
  const { events, entries } = await replayPiTurn("pi-tool-turn.jsonl");
  // contract/endpoints.md, steps 6–35: one assistant per model call; tools resolve before the step ends.
  const toolStep = (...progress: "session.tool.progress"[]) => [
    "session.step.started", "session.step.first-token", "session.tool.input.started", "session.tool.input.ended",
    "session.tool.called", "session.step.streamed", ...progress, "session.tool.success", "session.step.ended", "session.usage.updated",
  ] as const;
  expect(milestones(events)).toEqual([
    "session.execution.started", "session.instructions.updated",
    ...toolStep(), ...toolStep("session.tool.progress", "session.tool.progress"), ...toolStep(),
    "session.step.started", "session.step.first-token", "session.text.started", "session.text.ended",
    "session.step.streamed", "session.step.ended", "session.usage.updated", "session.execution.succeeded",
  ]);
  const starts = events.filter(event => event.type === "session.tool.input.started").map(({ data }) => data);
  expect(starts.map(start => start.name)).toEqual(["read", "bash", "edit"]);
  expect(events.filter(event => event.type === "session.tool.success").map(({ data }) =>
    [starts.find(start => start.id === data.id)?.assistantMessageID, data.assistantMessageID, data.content[0]],
  )).toEqual([
    ["msg_1", "msg_1", { type: "text", text: "bridge demo\n" }],
    ["msg_2", "msg_2", { type: "text", text: "1 sample.txt\n" }],
    ["msg_3", "msg_3", { type: "text", text: "Successfully replaced 1 block(s) in sample.txt." }],
  ]);

  const editID = starts.find(start => start.name === "edit")?.id;
  const success = events.find(event => event.type === "session.tool.success" && event.data.id === editID);
  const savedEdit = toOpenCodeMessages(entries, () => undefined).flatMap(message => message.type === "assistant" ? message.content : [])
    .find(part => part.type === "tool" && part.id === editID);
  const metadata = { files: [{ file: "sample.txt", status: "modified", additions: 1, deletions: 1,
    patch: "--- sample.txt\n+++ sample.txt\n@@ -1,1 +1,1 @@\n-bridge demo\n+bridge verified\n" }] };
  expect(success?.data).toMatchObject({ metadata });
  expect(savedEdit).toMatchObject({ state: { status: "completed", metadata } });
});

test("Pi abort closes the open reasoning with its received text and never reports success", async () => {
  const { events } = await replayPiTurn("pi-interrupted-turn.jsonl");
  expect(milestones(events)).toEqual([
    "session.execution.started", "session.instructions.updated", "session.step.started", "session.step.first-token",
    "session.reasoning.started", "session.reasoning.ended", "session.step.failed", "session.execution.interrupted",
  ]);
  const end = events.find(event => event.type === "session.reasoning.ended");
  expect(end?.data).toEqual({
    sessionID: "ses_fixture", assistantMessageID: "msg_1", ordinal: 0,
    text: "I'm planning to produce 1000 imaginary flower names by hand, without tools. I'll build them from combinations of word lists, aiming for 40 first parts and 25 second parts, and write them out in blocks of 50 so the count stays accurate.\n\n",
  });
  expect(events.at(-1)).toEqual({ type: "session.execution.interrupted", data: { sessionID: "ses_fixture", reason: "user" } });
});

test("A displayed extension message survives a transcript reload as a system notice; a hidden one does not", () => {
  const at = (ms: number) => new Date(ms).toISOString();
  const custom = (id: string, display: boolean, content: CustomMessageEntry["content"]): CustomMessageEntry =>
    ({ type: "custom_message", id, parentId: null, timestamp: at(2_000), customType: "report", content, display });
  const messages = toOpenCodeMessages([
    custom("c1", true, "## Report\nall good"),
    custom("c2", false, "context only for the model"),
    custom("c3", true, [{ type: "text", text: "first" }, { type: "image", data: "AA==", mimeType: "image/png" }, { type: "text", text: "second" }]),
    custom("c4", true, "   "),
  ], () => undefined);
  expect(messages).toEqual([
    { type: "system", id: expect.stringMatching(/^msg_.*c1$/), time: { created: 2_000 }, text: "## Report\nall good", metadata: { piCustomType: "report" } },
    { type: "system", id: expect.stringMatching(/^msg_.*c3$/), time: { created: 2_000 }, text: "first\nsecond", metadata: { piCustomType: "report" } },
  ]);
});

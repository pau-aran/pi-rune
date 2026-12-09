# Pi session translation

Pi 1.7 JSONL and RPC are the source of truth for history and execution. Daisy Bloom reads the OpenCode wire format in [`contract/endpoints.md`](../contract/endpoints.md). The reference reducer is OpenCode's `packages/core/src/session/message-updater.ts` at `d39473afce`.

## Session and transcript

- Daisy Bloom-created `ses_…` IDs are passed unchanged to Pi; CLI UUIDs are exposed as `ses_cli_<uuid>` and decoded before acquiring a process. Daisy Bloom receives a draft immediately with no Pi process. A model selection can start Pi before the prompt; Pi still writes the session only once it has a conversation to save. Unprompted drafts are lost if the bridge restarts.
- Both clients use Pi's JSONL history. The bridge projects only the active parent chain. Historical message IDs come from Pi entry IDs. Live Pi messages have timestamps but **no entry IDs** until the append after `message_end`. The bridge binds the IDs it already sent (including Daisy Bloom's prompt ID) to Pi entry IDs at settlement in an adjacent `.rune-ids.json` file. No transcript content is stored there. A hard exit before settlement can lose the live IDs, not the Pi history.
- Session detail and list retain the latest execution start (`time.busy`) after recording its settlement (`time.idle`). After a bridge restart, Pi JSONL has no execution events, so the first assistant step and the synthesized idle marker stand in for those times.
- Session information uses Pi's session name, or a short first-prompt title without a second model call. Cost and usage come from Pi's assistant usage, not from an invented title call. Pi's saved `ThinkingContent` has text and optional provider signature/visibility, but no start or end time. The assistant message timestamp and JSONL entry timestamp bracket the whole assistant step, not its reasoning block. Reloaded reasoning duration therefore stays an estimate, even when Pi records a duration for the whole assistant message.

| Pi message or entry | OpenCode projection |
|---|---|
| `user` | `user` with top-level `text`. Image blocks become inline `files` (`data`, `mime`, `source: inline`), so Daisy Bloom shows the user's images. |
| `assistant` | `assistant`, with the Pi catalog's `pi` agent and actual provider/model/effort. `text` becomes text, `thinking` becomes reasoning, `toolCall` becomes a tool part. Provider signatures and hidden thinking are not forwarded. |
| `toolResult` | Folded into the matching assistant tool's completed or error state. Text results are preserved. For a successful `edit`, Pi's unified patch becomes OpenCode's `metadata.files` in both the success event and the saved message, so Daisy Bloom shows the file and its diff. Other implementation-specific details, image blocks and nested calls are not forwarded. |
| `bashExecution` | `shell` with command, text output, exit code, and truncation/cancel state. This is different from an assistant's `bash` tool. |
| `compaction` / `compactionSummary` | The persisted compaction entry becomes a completed `compaction` with its summary. The model-only `compactionSummary` role isn't repeated. Pi does not retain the reason on the entry; reload uses `auto`. |
| `system`, `branchSummary`, `custom` / `custom_message` | Not printed in Daisy Bloom's transcript. Pi still loads them for its own context. Live custom messages also emit `pi.message`. |
| `session_info` | Supplies session title, not a transcript item. |
| `model_change`, `thinking_level_change`, `usage`, `context_edit`, `branch_summary`, `custom`, `label` entries | No standalone transcript items. Assistant model and usage are read from the recorded message. Context edits and branch summaries are Pi's model context, not rewrites of what Daisy Bloom shows. |
| No Pi idle message | Synthesized from the final assistant stop reason on reload. `aborted` maps to interrupted; `error` maps to failed. A tool-only step does not end the run. |

## Fork

`POST /fork` copies the session's active Pi branch before message `before`, or all of it when `before` is omitted, into a new Pi session file (packages/core/src/session/projector.ts `projectFork`). It returns the new session and emits `session.created`. The fork's messages get new IDs, and its title is the parent's with ` (fork #n)`, kept in a `session_info` entry. Its header has no `parentSession`, which the bridge would project as `parentID`, a subagent's link. Official forks have no parent, so the fork lists as a root session and can be rewound and forked again. `before` that is not on the branch answers `404`.

## Revert

Daisy Bloom's Undo and Revert to here call `interrupt`, `wait`, then `revert/stage`, as official does (`packages/core/src/session/revert.ts`).

- `POST /revert/stage` stages the boundary at `messageID` and emits `session.revert.staged`. Session detail and list then carry `revert: {messageID}`, and Daisy Bloom hides that message and everything after it. The bridge keeps the staged boundary in memory, so a bridge restart clears it and the messages show again.
- `DELETE /revert` clears it and emits `session.revert.cleared`.
- `POST /revert/commit`, and a prompt or command sent while a revert is staged, commit it and emit `session.revert.committed` with `to`. Official deletes the messages from the boundary on. Pi's session is a tree, so the bridge closes the session's Pi process and appends a `custom` entry (`customType: "daisy-bloom.revert"`) whose parent is the boundary's parent. That entry becomes Pi's leaf, and the dropped turns stay on an older branch that Pi's `/tree` can still reach.
- Each of the three answers `409` while the session has a run.
- Pi keeps no file snapshots, so `files` is ignored. A revert never restores files, and `revert` has no `snapshot` or `files`.

## Stream

`POST /prompt` acknowledges the inbox item before starting Pi. Inline image `files` (`data:image/…;base64,` URIs) go to Pi's `prompt` as `images`; any other file, agent or skill attachment is refused with `501`. Text may be empty when an image is attached. The bridge emits `session.inbox.enqueued`, `session.execution.started`, `session.instructions.updated` (empty delta; Pi manages its own instructions), then `session.inbox.delivered` when Pi starts the user message. As in the official reducer, text and reasoning ordinals count separately, even when both use the same ordinal in one assistant. The bridge does not fabricate OpenCode snapshots or tool jobs.

### Steering

A `POST /prompt` to a session that is already running steers it, as official's default `delivery: "steer"` does (`packages/core/src/session/prompt.ts`). Queued delivery (`delivery: "queue"`, `resume: false`) is still refused with `501`. Each run keeps its undelivered inputs in order in an explicit inbox (`src/run-inbox.ts`): the run's prompt, then steers that are `waiting` (Pi is starting, stopping or settling) or `sent` (Pi took them).

- The bridge emits `session.inbox.enqueued` for the steer at once. `GET /api/session/{id}/inbox` lists the run's undelivered inputs.
- Once Pi runs, each steer goes to Pi's `steer` command with its text and images. Pi delivers it after the current turn's tool calls, before its next model call.
- Pi delivers inputs in the order it got them, so each Pi user `message_start` delivers the oldest input. The bridge emits `session.inbox.delivered` and binds the inbox ID to that message, so the steer keeps its ID after reload (`.rune-ids.json`). A user message with no input given to Pi (from an extension) binds no ID.
- If Pi's input handler consumes the steer, or Pi refuses it (an extension command such as `/name`), the bridge emits `session.inbox.cancelled`.
- `POST /api/experimental/session/{id}/wait` answers `204` once the session has no run, at once when it is idle (official `execution.awaitIdle`). Daisy Bloom's rewind calls it between `interrupt` and `revert/stage`.
- At settlement, Pi keeps any steers it did not deliver in its queue for its next run. The bridge clears that queue. After a successful run, it starts a new run with the leftover steers: Pi can settle just before a steer reaches it. After a stop or failure, steers Pi already held are cancelled; official's interrupt also takes the pending wakes (`packages/core/src/session/run-coordinator.ts`). Steers sent after the stop began start a new run.

| Pi JSON/RPC event | OpenCode projection |
|---|---|
| `agent_start`, `turn_start` | No direct event; the bridge has already admitted the execution and waits for an assistant header to start a step. |
| `message_start` (assistant) | `session.step.started`. |
| `message_start` (user) | Marks the oldest undelivered prompt or steer delivered and binds its ID. Other roles have no live event. |
| `message_update`: `text_start`, `text_delta`, `text_end` | `session.text.started`, `session.text.delta`, `session.text.ended`. First content also emits `session.step.first-token`. |
| `message_update`: `thinking_start`, `thinking_delta`, `thinking_end` | `session.reasoning.started`, `session.reasoning.delta`, `session.reasoning.ended`; first content has the same first-token behavior. |
| `message_update`: `toolcall_start`, `toolcall_delta`, `toolcall_end` | `session.tool.input.started` (real name), `session.tool.input.delta`, `session.tool.input.ended` then `session.tool.called` (parsed input, `executed: true`). |
| `message_update`: `start`, `done`, `error` | Dropped; Pi normally reports these through `message_start` and `message_end`. |
| `message_end` (assistant) | Closes any open parts, then `session.step.streamed` unless aborted. Other roles have no live event here. |
| `tool_execution_start` | Fills in lifecycle for a call that had no input stream. Nested execution events are dropped. |
| `tool_execution_update`, `tool_execution_end` | `session.tool.progress` with latest text, then `session.tool.success` or `session.tool.failed` (text output included). |
| `turn_end` | `session.step.ended` and cumulative `session.usage.updated`, or `session.step.failed`. Pi runs the tools before ending their assistant step. |
| `agent_end` | Not terminal; Pi may still retry or recover. |
| `agent_settled` | Exactly one `session.execution.succeeded`, `session.execution.failed`, or `session.execution.interrupted`. Abort closes the current part before the step failure, with no `session.step.ended`. |
| `prompt` RPC response with `disposition: "handled"` and no agent run | `session.inbox.cancelled` removes the inbox item without adding a transcript message. The execution ends as succeeded, or interrupted if a stop was requested. |
| `compaction_start`, `compaction_end` | `session.compaction.started`, then `session.compaction.ended` or `session.compaction.failed` within a run. |
| `auto_retry_start`, `auto_retry_end` | Start emits `session.retry.scheduled` when a failed step is known; end has no separate event. |
| `summarization_retry_scheduled`, `summarization_retry_attempt_start`, `summarization_retry_finished` | Dropped; the bridge reports compaction's final outcome instead. |
| `session_info_changed` | In a run, `session.renamed` when Pi has a name; a rename requested through the HTTP route also emits it. |
| `thinking_level_changed` | Invalidates the directory's catalogue during a run. The HTTP model route emits `session.model.selected` and invalidates the same catalogue. |
| `queue_update`, `entry_appended` | No live projection. Steers are tracked from the bridge's own inbox (see Steering); queued prompts and extension context cards are not supported. |
| `bash_execution_update`, `extension_error` | Not projected. The bridge does not drive the direct RPC `bash` command. |
| `extension_ui_request` (`select`, `confirm`, `input`, `editor`) | `form.created`: a single string choice, yes/no, or free-text field. The form stays in `GET /api/session/{id}/form` until answered or cancelled. Daisy Bloom's question dock ignores input placeholders and editor prefill, though the bridge includes both in the form. |
| `extension_ui_request` (`notify`) | `tui.toast.show`, using Pi's `info`, `warning` or `error` severity. The [`pi-toast` plugin](../../plugins/pi-toast/) displays it in Daisy Bloom. |
| `extension_ui_request` (`setStatus`) | Dropped. Daisy Bloom has no slot for Pi's keyed footer status. |
| `extension_ui_request` (`setWidget`, `setTitle`) | `pi.widget` and `pi.title`; see [the extension event contract](extensions.md). The `pi-widget` plugin draws widgets; the title is available to plugins but does not rename the session. |
| `extension_ui_request` (`set_editor_text`) | Dropped. The bridge does not replace Daisy Bloom's composer text. |

The `src/translate/fixtures/` turns were recorded from the unmodified Pi RPC subprocess during the Daisy Bloom demo. RPC responses, system instructions, provider response IDs and diagnostics were removed. The tool turn preserves the documented step order, with three Pi tools rather than the oracle's one Code Mode `execute` call. The interrupted turn ended during reasoning, which Pi persisted as a partial block.

## Extension dialogs and notifications

A form reply returns the selected string, typed text, or Boolean to the originating Pi process. Dismissal, interruption, or a Pi timeout removes the form and sends a cancellation. A process exit also removes the form, but delivery to a dead process is impossible. Settled forms are not retained; late replies see `FormNotFoundError`. Pi does not report an extension's private `AbortSignal` to the bridge, so a signal can close Pi's wait before Daisy Bloom's form disappears at run settlement.

Daisy Bloom doesn't display `tui.toast.show` natively; the bundled `pi-toast` plugin listens on the active server and displays it. Daisy Bloom's toast API has no warning variant, so warning and info both use the default style.

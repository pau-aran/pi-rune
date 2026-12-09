import type { SessionEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, ToolResultMessage, Usage } from "@earendil-works/pi-ai";
import type { components } from "../../opencode-api";
import type { PiSessionSummary } from "../../pi/index";
import { openCodeEditMetadata } from "../edit-metadata";

type Schemas = components["schemas"];
type Message = Schemas["Session.Message.Info"];
type Assistant = Schemas["Session.Message.Assistant"];
type ToolContent = [Schemas["Tool.Content"]];

/** Expose CLI IDs without colliding with Rune-created `ses_` IDs. */
export function openCodeSessionId(piId: string): string {
  return piId.startsWith("ses_") ? piId : `ses_cli_${piId}`;
}

/** Recover the Pi ID from an OpenCode session ID without a lookup table. */
export function piSessionId(sessionID: string): string {
  return sessionID.startsWith("ses_cli_") ? sessionID.slice(8) : sessionID;
}

/** Project Pi's usage; Pi includes reasoning in output, OpenCode counts it separately. */
export function openCodeUsage(usage?: Usage) {
  const reasoning = usage?.reasoning ?? 0;
  return {
    cost: usage?.cost.total ?? 0,
    tokens: {
      input: usage?.input ?? 0, output: (usage?.output ?? 0) - reasoning, reasoning,
      cache: { read: usage?.cacheRead ?? 0, write: usage?.cacheWrite ?? 0 },
    },
  } satisfies Pick<Schemas["Session.Info"], "cost" | "tokens">;
}

/** Sum transcript usage without counting cache or reasoning tokens twice. */
export function transcriptUsage(messages: readonly Message[]) {
  const total = openCodeUsage();
  for (const message of messages) {
    if (message.type !== "assistant") continue;
    total.cost += message.cost ?? 0;
    if (!message.tokens) continue;
    const { input, output, reasoning, cache } = message.tokens;
    total.tokens.input += input;
    total.tokens.output += output;
    total.tokens.reasoning += reasoning;
    total.tokens.cache.read += cache.read;
    total.tokens.cache.write += cache.write;
  }
  return total;
}

/** Estimate saved execution times from the first assistant step and the final idle marker. */
export function transcriptExecutionTimes(messages: readonly Message[]): Pick<Schemas["Session.Info"]["time"], "busy" | "idle"> {
  const lastStep = messages.findLastIndex(message => message.type === "assistant");
  let busy: number | undefined;
  for (let i = lastStep; i >= 0; i--) {
    const message = messages[i]!;
    if (message.type === "idle") break;
    if (message.type === "assistant") busy = message.time.created;
  }
  const idle = messages.findLast(message => message.type === "idle")?.time.created;
  return { busy, idle };
}

/**
 * The model and thinking level Pi resumes the branch with (Pi's `getSessionContextSettings`): the
 * last `model_change` or assistant message, and the last `thinking_level_change`.
 */
export function piSessionModel(entries: readonly SessionEntry[]): Schemas["Model.Ref"] | undefined {
  let model: Schemas["Model.Ref"] | undefined;
  let variant: string | undefined;
  for (const entry of entries) {
    if (entry.type === "thinking_level_change") variant = entry.thinkingLevel;
    else if (entry.type === "model_change") model = { id: entry.modelId, providerID: entry.provider };
    else if (entry.type === "message" && entry.message.role === "assistant") model = { id: entry.message.model, providerID: entry.message.provider };
  }
  return model && (variant ? { ...model, variant } : model);
}

/** Use a Pi session name when set; otherwise use the first prompt as a local title. */
export function openCodeSessionInfo(summary: PiSessionSummary, projectID: string, parentID?: string): Schemas["Session.Info"] {
  return {
    id: openCodeSessionId(summary.id), agent: "pi", projectID, parentID,
    location: { directory: summary.cwd },
    time: { created: summary.createdAt, updated: summary.lastActivityAt },
    title: summary.name ?? summary.firstUserMessage?.trim().replace(/\s+/g, " ").slice(0, 80),
    ...openCodeUsage(),
  };
}

/** Return display text from Pi blocks; image attachments are not projected. */
export function piContentText(content: string | readonly ({ type: "text"; text: string } | { type: "image" })[]): string {
  return typeof content === "string" ? content : content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
}

/** Project a user's Pi image blocks to the inline files OpenCode stores for a prompt. */
function openCodeUserFiles(content: string | readonly ({ type: "text" } | { type: "image"; data: string; mimeType: string })[]): Schemas["Prompt.FileAttachment"][] | undefined {
  if (typeof content === "string") return;
  const files = content.flatMap(block => block.type === "image" ? [{ data: block.data, mime: block.mimeType, source: { type: "inline" as const } }] : []);
  return files.length ? files : undefined;
}

/** Represent textual Pi tool output in the nonempty OpenCode content shape. */
export function openCodeToolOutput(output: string): ToolContent {
  return [{ type: "text", text: output }];
}

/** Project Pi's assistant stop reason to an OpenCode finish value. */
export function openCodeFinish(message: AssistantMessage): NonNullable<Assistant["finish"]> {
  switch (message.stopReason) {
    case "toolUse": return "tool-calls";
    case "stop": case "length": case "error": return message.stopReason;
    default: return "unknown";
  }
}

/** Produce the same structured assistant error for a live or saved message. */
export function openCodeStepError(message: AssistantMessage): Schemas["Session.StructuredError"] | undefined {
  if (message.stopReason === "aborted") return { type: "aborted", message: "Step interrupted" };
  if (message.stopReason === "error") return { type: "provider", message: message.errorMessage ?? "Pi model request failed" };
}

/** Assistant header shared by persisted and streaming transcript pages. */
export function openCodeAssistant(id: string, message: AssistantMessage): Assistant {
  return {
    type: "assistant", id, time: { created: message.timestamp }, agent: "pi",
    model: { id: message.model, providerID: message.provider, variant: message.thinkingLevel }, content: [],
  };
}

/** Walk Pi's active branch; older branches remain on disk for the Pi CLI. */
export function activePiBranch(entries: readonly SessionEntry[]): SessionEntry[] {
  const byID = new Map(entries.map(entry => [entry.id, entry]));
  const branch: SessionEntry[] = [];
  let entry = entries.at(-1);
  while (entry && byID.delete(entry.id)) {
    branch.push(entry);
    entry = entry.parentId === null ? undefined : byID.get(entry.parentId);
  }
  return branch.reverse();
}

/** Match a streamed role/timestamp to its Pi entry once the entry is written. */
export function streamedMessageKey(message: Pick<SessionMessageEntry["message"], "role" | "timestamp">): string {
  return `${message.role}:${message.timestamp}`;
}

/** Match Rune's sort order for `msg_` IDs: low 48 bits of milliseconds shifted by twelve. */
export function openCodeMessageId(timestamp: number, suffix: string): string {
  const time = BigInt(timestamp) * 4096n & 0xffffffffffffn;
  return `msg_${time.toString(16).padStart(12, "0")}${suffix}`;
}

/** A Pi entry's OpenCode message ID: its Rune alias, else one made from its timestamp and Pi ID. */
export function openCodeEntryId(entry: SessionEntry, alias: (entry: SessionMessageEntry) => string | undefined): string {
  return (entry.type === "message" ? alias(entry) : undefined) ?? openCodeMessageId(Date.parse(entry.timestamp) || 0, entry.id);
}

/** Rebuild the visible transcript, joining tool results to the assistant that invoked them. */
export function toOpenCodeMessages(entries: readonly SessionEntry[], alias: (entry: SessionMessageEntry) => string | undefined): Message[] {
  const results = new Map<string, ToolResultMessage>();
  const messages: Message[] = [];
  for (const entry of [...entries].reverse()) {
    const created = Date.parse(entry.timestamp) || 0;
    const id = openCodeEntryId(entry, alias);
    if (entry.type === "compaction") {
      messages.push({ type: "compaction", id, time: { created }, status: "completed", reason: "auto", summary: entry.summary });
    }
    // An extension's `pi.sendMessage({ display: true })` output; Pi's TUI shows it in the transcript.
    if (entry.type === "custom_message" && entry.display) {
      const text = piContentText(entry.content);
      if (text.trim()) messages.push({ type: "system", id, time: { created }, text, metadata: { piCustomType: entry.customType } });
    }
    if (entry.type !== "message") continue;
    const message = entry.message;
    switch (message.role) {
      case "toolResult": results.set(message.toolCallId, message); break;
      case "user": messages.push({ type: "user", id, time: { created: message.timestamp }, text: piContentText(message.content), files: openCodeUserFiles(message.content) }); break;
      case "assistant": {
        const projected = completedAssistant(id, message, created, results);
        if (projected.finish !== "tool-calls") messages.push({
          type: "idle", id: `${id}_idle`, time: { created }, error: projected.error,
          outcome: message.stopReason === "aborted" ? "interrupted" : projected.error ? "failed" : "succeeded",
        });
        messages.push(projected);
        break;
      }
      case "bashExecution": messages.push({
        type: "shell", id, shellID: id, command: message.command, status: message.cancelled ? "killed" : "exited",
        exit: message.exitCode, time: { created: message.timestamp, completed: created },
        output: { output: message.output, cursor: Buffer.byteLength(message.output), size: Buffer.byteLength(message.output), truncated: message.truncated },
      }); break;
    }
  }
  return messages.reverse();
}

function completedAssistant(id: string, message: AssistantMessage, completed: number, results: Map<string, ToolResultMessage>): Assistant {
  const content = message.content.map((block): Assistant["content"][number] => {
    switch (block.type) {
      case "text": return { type: "text", text: block.text };
      case "thinking": return { type: "reasoning", text: block.thinking, time: { created: message.timestamp, completed } };
      case "toolCall": {
        const result = results.get(block.id);
        results.delete(block.id);
        const input = block.arguments;
        const text = result ? piContentText(result.content) : "Pi did not record a tool result";
        const output = openCodeToolOutput(text);
        return {
          type: "tool", id: block.id, name: block.name, executed: true,
          time: { created: message.timestamp, completed: result?.timestamp },
          state: !result || result.isError
            ? { status: "error", input, error: { type: "tool", message: text }, content: output }
            : { status: "completed", input, content: output, metadata: openCodeEditMetadata(block.name, input.path, result) },
        };
      }
    }
  });
  return {
    ...openCodeAssistant(id, message), content, time: { created: message.timestamp, completed },
    finish: openCodeFinish(message), rawFinish: message.rawStopReason, error: openCodeStepError(message), ...openCodeUsage(message.usage),
  };
}

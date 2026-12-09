import { isAbsolute, relative } from "node:path";
import type { CompactionEntry, SessionEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, ImageContent, SystemMessage, TextContent, Tool, Usage } from "@earendil-works/pi-ai";
import { openCodeEntryId } from "./history";

// Rune's context plugin reads these slim shapes (plugins/context/analyze.js `snapshotFromServer`,
// `fetchRawIndex`); they come from anomalyco/opencode#68429 and are not in contract/opencode-openapi.json.

/** A preview handle the plugin resolves against `prompt` or `GET /api/session/:id/message/:mid`. */
type ContextRef =
  | { kind: "system"; source: string; index: number; name: string }
  | { kind: "tools"; name: string }
  | { kind: "message" | "compaction"; messageID: string; index?: number }
  | { kind: "part"; messageID: string; index?: number; partID?: string; toolName?: string };

type Category = "compaction" | "codemode" | "files" | "shell" | "agents" | "media" | "skills" | "agents_global"
  | "agents_local" | "mcp" | "cm_catalog" | "baseline" | "reasoning" | "chat" | "notices";

/** One block of what Pi sends the model, in wire order. */
type Part = {
  id: string; slot: "system" | "tools" | "messages"; wire: string; role: string; category: Category;
  title: string; chars: number; tokens: number; ref?: ContextRef; text?: string;
};

type PromptEntry = { source: string; label: string; tokens: number; chars: number; text: string };

type Step = { input: number; cacheRead: number; cacheWrite: number; prompt: number; delta: number; primary: Category };

type Alias = (entry: SessionMessageEntry) => string | undefined;

/** Pi's model context for one session branch, split into the categories Rune's Context tab shows. */
export type PiContext = {
  parts: Part[]; system: PromptEntry[]; tools: PromptEntry[]; steps: Step[];
  model?: { providerID: string; id: string }; compacted: boolean; throughSeq: number;
  session: { input: number; cacheRead: number; cacheWrite: number };
  media: { count: number; bytes: number };
};

// Pi's own estimate (`estimateTokens` in pi-coding-agent's compaction): four characters a token, 1,200 an image.
const IMAGE_TOKENS = 1200;
const estimate = (chars: number) => Math.ceil(chars / 4);
const TITLE_MAX = 56;

const FILE_TOOLS = new Set(["read", "edit", "write", "grep", "find", "ls", "glob", "multiedit"]);
const SHELL_TOOLS = new Set(["bash", "git_bash", "powershell"]);
const AGENT_TOOLS = new Set(["subagent", "task", "agent"]);
const SECTION_CATEGORY: Record<string, Category> = { tools: "cm_catalog", skills: "skills", mcp_servers: "mcp" };
const INSTRUCTIONS_RE = /<project_instructions path="([^"]*)">[\s\S]*?<\/project_instructions>/g;

function toolCategory(name: string): Category {
  if (FILE_TOOLS.has(name)) return "files";
  if (SHELL_TOOLS.has(name)) return "shell";
  if (AGENT_TOOLS.has(name)) return "agents";
  return "codemode";
}

function title(text: string): string {
  return text.trim().replace(/\s+/g, " ").slice(0, TITLE_MAX);
}

function blocks(content: string | readonly (TextContent | ImageContent)[]): { text: string; images: ImageContent[] } {
  if (typeof content === "string") return { text: content, images: [] };
  return {
    text: content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n"),
    images: content.filter((block): block is ImageContent => block.type === "image"),
  };
}

/** Pi's leading system message after replaying every patch (pi-ai `SystemMessage`). */
function replaySystem(messages: readonly SystemMessage[]) {
  const content: string[] = [];
  const sections = new Map<string, string>();
  const tools = new Map<string, Tool>();
  for (const message of messages) {
    const text = blocks(message.content).text;
    if (text) content.push(text);
    for (const [name, value] of Object.entries(message.sections ?? {})) {
      if (value === null) sections.delete(name);
      else sections.set(name, value);
    }
    for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
    for (const tool of message.toolsAdded ?? []) tools.set(tool.name, tool);
  }
  return { content, sections, tools };
}

/**
 * The entries Pi sends after compaction (pi-coding-agent `buildContextEntries`): the latest compaction,
 * the kept non-system entries before it, then everything after it.
 */
function contextEntries(branch: readonly SessionEntry[]): { compaction?: CompactionEntry; entries: SessionEntry[] } {
  const at = branch.findLastIndex(entry => entry.type === "compaction");
  if (at === -1) return { entries: [...branch] };
  // SAFETY: findLastIndex matched `type === "compaction"`.
  const compaction = branch[at] as CompactionEntry;
  const kept = branch.findIndex(entry => entry.id === compaction.firstKeptEntryId);
  const before = kept === -1 || kept > at ? [] : branch.slice(kept, at).filter(entry => !(entry.type === "message" && entry.message.role === "system"));
  return { compaction, entries: [compaction, ...before, ...branch.slice(at + 1)] };
}

/** Split `project_context` into one entry per AGENTS.md so global and project files show apart. */
function systemEntries(name: string, text: string, cwd: string): (PromptEntry & { category: Category })[] {
  const source = `section/${name}`;
  const whole = { source, label: name, text, chars: text.length, tokens: estimate(text.length) };
  if (name !== "project_context") return [{ ...whole, category: SECTION_CATEGORY[name] ?? "baseline" }];
  const files = [...text.matchAll(INSTRUCTIONS_RE)].map(match => {
    const path = match[1] ?? "";
    const local = path !== "" && !relative(cwd, path).startsWith("..") && !isAbsolute(relative(cwd, path));
    return { source, label: path, text: match[0], chars: match[0].length, tokens: estimate(match[0].length), category: local ? "agents_local" as const : "agents_global" as const };
  });
  const rest = text.replace(INSTRUCTIONS_RE, "");
  return [...files, { source, label: name, text: rest, chars: rest.length, tokens: estimate(rest.length), category: "baseline" }];
}

/** Rebuild Pi's model context for `branch` (from `readPiEntries`) without asking Pi. */
export function piContext(branch: readonly SessionEntry[], alias: Alias, cwd: string): PiContext {
  const { compaction, entries } = contextEntries(branch);
  const systemMessages = entries.flatMap(entry => entry.type === "message" && entry.message.role === "system" ? [entry.message] : []);
  const replayed = replaySystem(compaction?.systemMessage
    ? [compaction.systemMessage, ...systemMessages]
    : branch.flatMap(entry => entry.type === "message" && entry.message.role === "system" ? [entry.message] : []));

  const parts: Part[] = [];
  const system: PromptEntry[] = [];
  const pushSystem = (entry: PromptEntry & { category: Category }) => {
    if (!entry.chars) return;
    const index = system.length;
    system.push({ source: entry.source, label: entry.label, tokens: entry.tokens, chars: entry.chars, text: entry.text });
    parts.push({
      id: `system-${index}`, slot: "system", wire: entry.source, role: "system", category: entry.category,
      title: entry.label, chars: entry.chars, tokens: entry.tokens, text: entry.text,
      ref: { kind: "system", source: entry.source, index, name: entry.label },
    });
  };
  replayed.content.forEach(text => pushSystem({ source: "system/content", label: "Base prompt", text, chars: text.length, tokens: estimate(text.length), category: "baseline" }));
  for (const [name, text] of replayed.sections) systemEntries(name, text, cwd).forEach(pushSystem);

  const tools = [...replayed.tools.values()].map((tool, index) => {
    const text = JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters }, null, 2);
    const entry = { source: `tools[${index}]`, label: tool.name, text, chars: text.length, tokens: estimate(text.length) };
    parts.push({ id: `tool-${tool.name}`, slot: "tools", wire: entry.source, role: "system", category: "cm_catalog", title: tool.name, chars: entry.chars, tokens: entry.tokens, text, ref: { kind: "tools", name: tool.name } });
    return entry;
  });

  return { ...messageParts(branch, entries, alias, parts), parts, system, tools, compacted: compaction !== undefined, throughSeq: branch.length };
}

/**
 * Split the provider's own output count across an assistant message's blocks by size. Chars alone miss
 * encrypted reasoning, which providers resend and count; its signature stands in for its size.
 * Falls back to Pi's estimate when the provider reported no output (or a context edit replaced it).
 */
function outputShares(content: AssistantMessage["content"], output: number): number[] {
  const visible = content.map(block => block.type === "text" ? block.text.length
    : block.type === "thinking" ? block.thinking.length : JSON.stringify(block.arguments).length);
  const weights = content.map((block, index) => visible[index]! + (block.type === "thinking" ? block.thinkingSignature?.length ?? 0 : 0));
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  if (!output || !total) return visible.map(estimate);
  return weights.map(weight => Math.round(output * weight / total));
}

/** Append message parts to `parts` and collect per-step usage, Pi's active model and media totals. */
function messageParts(branch: readonly SessionEntry[], entries: readonly SessionEntry[], alias: Alias, parts: Part[]) {
  const edits = new Map(branch.flatMap(entry => entry.type === "context_edit" ? [[entry.targetId, entry.replacement] as const] : []));
  const callers = new Map<string, { messageID: string; index: number }>();
  const steps: Step[] = [];
  const session = { input: 0, cacheRead: 0, cacheWrite: 0 };
  const media = { count: 0, bytes: 0 };
  let model: PiContext["model"];
  let wire = 0;
  let sinceStep = new Map<Category, number>();

  const push = (part: Omit<Part, "slot" | "tokens"> & { tokens?: number }) => {
    const tokens = part.tokens ?? estimate(part.chars);
    if (!tokens) return;
    parts.push({ ...part, slot: "messages", tokens });
    sinceStep.set(part.category, (sinceStep.get(part.category) ?? 0) + tokens);
  };
  const pushImages = (images: readonly ImageContent[], id: string, role: string, ref?: ContextRef) => images.forEach((image, index) => {
    media.count += 1;
    media.bytes += Math.round(image.data.length * 0.75);
    push({ id: `${id}-img-${index}`, wire: `messages[${wire}].image`, role, category: "media", title: image.mimeType, chars: 0, tokens: IMAGE_TOKENS, ref });
  });
  const step = (usage: Usage) => {
    const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
    if (!prompt) return;
    session.input += usage.input;
    session.cacheRead += usage.cacheRead;
    session.cacheWrite += usage.cacheWrite;
    const primary = [...sinceStep].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "chat";
    steps.push({ input: usage.input, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite, prompt, delta: prompt - (steps.at(-1)?.prompt ?? 0), primary });
    sinceStep = new Map();
  };

  for (const entry of entries) {
    const id = openCodeEntryId(entry, alias);
    const edit = edits.get(entry.id);
    if (edit === null) continue;
    switch (entry.type) {
      case "compaction":
        push({ id, wire: `messages[${wire}].compactionSummary`, role: "user", category: "compaction", title: "Compaction summary", chars: entry.summary.length, ref: { kind: "compaction", messageID: id } });
        break;
      case "branch_summary":
        push({ id, wire: `messages[${wire}].branchSummary`, role: "user", category: "compaction", title: "Branch summary", chars: entry.summary.length, text: entry.summary });
        break;
      case "custom_message": {
        const { text, images } = blocks(edit?.content as typeof entry.content ?? entry.content);
        push({ id, wire: `messages[${wire}].custom`, role: "user", category: "notices", title: entry.customType, chars: text.length, text });
        pushImages(images, id, "user");
        break;
      }
      case "message": {
        const message = entry.message;
        switch (message.role) {
          case "user": {
            const { text, images } = blocks(edit?.content as typeof message.content ?? message.content);
            push({ id, wire: `messages[${wire}].user`, role: "user", category: "chat", title: title(text) || "User message", chars: text.length, ref: { kind: "message", messageID: id } });
            pushImages(images, id, "user", { kind: "message", messageID: id });
            break;
          }
          case "assistant": {
            step(message.usage);
            model = { providerID: message.provider, id: message.model };
            const content = edit?.content as typeof message.content ?? message.content;
            const shares = outputShares(content, edit ? 0 : message.usage.output);
            content.forEach((block, index) => {
              const at = `messages[${wire}].assistant.content[${index}]`;
              const tokens = shares[index];
              if (block.type === "text") push({ id: `${id}-${index}`, wire: at, role: "assistant", category: "chat", title: title(block.text) || "Assistant text", chars: block.text.length, tokens, ref: { kind: "part", messageID: id, index } });
              else if (block.type === "thinking") push({ id: `${id}-${index}`, wire: at, role: "assistant", category: "reasoning", title: "Thinking", chars: block.thinking.length, tokens, ref: { kind: "part", messageID: id, index } });
              else {
                callers.set(block.id, { messageID: id, index });
                push({ id: `tool-${block.id}`, wire: at, role: "assistant", category: toolCategory(block.name), title: `${block.name} call`, chars: JSON.stringify(block.arguments).length, tokens, ref: { kind: "part", messageID: id, partID: block.id, toolName: block.name } });
              }
            });
            break;
          }
          case "toolResult": {
            const caller = callers.get(message.toolCallId);
            const ref: ContextRef | undefined = caller && { kind: "part", messageID: caller.messageID, partID: message.toolCallId, toolName: message.toolName };
            const { text, images } = blocks(edit?.content as typeof message.content ?? message.content);
            push({ id: `tool-${message.toolCallId}-result`, wire: `messages[${wire}].toolResult`, role: "tool", category: toolCategory(message.toolName), title: `${message.toolName} result`, chars: text.length, ref, text: caller ? undefined : text });
            pushImages(images, `tool-${message.toolCallId}`, "tool", ref);
            break;
          }
          case "bashExecution":
            if (message.excludeFromContext) continue;
            push({ id, wire: `messages[${wire}].bashExecution`, role: "user", category: "shell", title: `$ ${title(message.command)}`, chars: message.command.length + message.output.length, ref: { kind: "message", messageID: id } });
            break;
          default:
            continue;
        }
        break;
      }
      default:
        continue;
    }
    wire += 1;
  }
  return { steps, session, media, model };
}

const withoutText = ({ text: _text, ...entry }: PromptEntry) => entry;

/** `GET /api/experimental/session/:id/context/usage`; `includeText` adds the prompt and tool texts for previews. */
export function contextUsage(context: PiContext, includeText: boolean) {
  const buckets = new Map<Category, { id: Category; tokens: number; count: number; items: { id: string; label: string; tokens: number; chars: number; ref?: ContextRef }[] }>();
  for (const part of context.parts) {
    let bucket = buckets.get(part.category);
    if (!bucket) buckets.set(part.category, bucket = { id: part.category, tokens: 0, count: 0, items: [] });
    bucket.tokens += part.tokens;
    bucket.count += 1;
    bucket.items.push({ id: part.id, label: part.title, tokens: part.tokens, chars: part.chars, ref: part.ref });
  }
  const last = context.steps.at(-1);
  return {
    buckets: [...buckets.values()],
    estimatedTotal: context.parts.reduce((total, part) => total + part.tokens, 0),
    steps: context.steps,
    window: { measured: last?.prompt ?? 0, model: context.model },
    cache: {
      last: last && { input: last.input, cacheRead: last.cacheRead, cacheWrite: last.cacheWrite },
      session: context.session,
      misses: context.steps.filter((step, index) => index > 0 && step.cacheRead === 0).length,
    },
    media: { ...context.media, dims: [] },
    compacted: context.compacted,
    throughSeq: context.throughSeq,
    prompt: {
      system: includeText ? context.system : context.system.map(withoutText),
      tools: includeText ? context.tools : context.tools.map(withoutText),
    },
  };
}

/** `GET /api/experimental/session/:id/context/raw`: every part in wire order; `includePrompt` adds prompt and tool texts. */
export function contextRaw(context: PiContext, includePrompt: boolean) {
  let offset = 0;
  const parts = context.parts.map(({ id: _id, ...part }, index) => {
    const offsetTokens = offset;
    offset += part.tokens;
    const text = part.slot === "messages" || includePrompt ? part.text : undefined;
    return { ...part, index, offsetTokens, text };
  });
  return { source: "saved", model: context.model, measuredPrompt: context.steps.at(-1)?.prompt ?? 0, throughSeq: context.throughSeq, parts };
}

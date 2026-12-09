#!/usr/bin/env node
// Minimal Pi JSONL RPC stub for deterministic offline contract replay and synthetic SSE latency benchmarks.
// Speaks Pi 1.7 `--mode rpc` over stdio without calling any LLM provider.
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
function flag(name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

const noSession = args.includes("--no-session");
const sessionDir = flag("--session-dir") || process.env.PI_CODING_AGENT_SESSION_DIR;
const explicitFile = flag("--session");
const sessionId = flag("--session-id") || `ses_fake_${process.pid}`;
const cwd = process.cwd();

let sessionFile = explicitFile;
if (!noSession && !sessionFile && sessionDir) {
  sessionFile = join(sessionDir, `${Date.now()}_${sessionId}.jsonl`);
}

const MODELS = [
  {
    id: "scripted",
    name: "Scripted Model",
    provider: "lmstudio",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:4322/v1",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 16384,
  },
  {
    id: "deepseek-v4.1-flash-free",
    name: "DeepSeek V4.1 Flash Free",
    provider: "opencode",
    api: "openai-completions",
    baseUrl: "https://example.invalid/v1",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 16384,
  },
];

let activeModel = MODELS[0];
let thinkingLevel = "medium";
let isStreaming = false;
let lastEntryId = null;
let entrySeq = 0;
let slowTimer = null;
let abortRun = null;

function emit(record) {
  process.stdout.write(`${JSON.stringify(record)}\n`);
}

function nextId() {
  entrySeq += 1;
  return `e${entrySeq.toString(16).padStart(7, "0")}`;
}

function ensureSessionFile() {
  if (noSession || !sessionFile) return;
  if (existsSync(sessionFile)) return;
  mkdirSync(dirname(sessionFile), { recursive: true });
  const header = {
    type: "session",
    version: 3,
    id: sessionId,
    timestamp: new Date().toISOString(),
    cwd,
  };
  writeFileSync(sessionFile, `${JSON.stringify(header)}\n`);
}

function appendEntry(entry) {
  if (noSession || !sessionFile) return;
  ensureSessionFile();
  const id = nextId();
  const full = { ...entry, id, parentId: lastEntryId, timestamp: new Date().toISOString() };
  lastEntryId = id;
  appendFileSync(sessionFile, `${JSON.stringify(full)}\n`);
}

function usage(input, output, reasoning = 0) {
  return {
    input,
    output: output + reasoning,
    reasoning,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: input + output + reasoning,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function makeAssistant(content, stopReason, ts, msgUsage, rawStopReason = "stop") {
  return {
    role: "assistant",
    content,
    api: activeModel.api,
    provider: activeModel.provider,
    model: activeModel.id,
    usage: msgUsage,
    stopReason,
    rawStopReason,
    thinkingLevel,
    timestamp: ts,
  };
}

function runBurstPrompt(message) {
  // Synthetic burst mode for SSE latency measurement: `burst:<count>:<intervalMs>`
  const [, countRaw, intervalRaw] = message.split(":");
  const count = Math.max(1, Number(countRaw) || 50);
  const intervalMs = Math.max(0, Number(intervalRaw) || 2);
  isStreaming = true;
  const userTs = Date.now();
  const userMsg = { role: "user", content: [{ type: "text", text: message }], timestamp: userTs };
  emit({ type: "agent_start" });
  emit({ type: "turn_start" });
  emit({ type: "message_start", message: userMsg });
  emit({ type: "message_end", message: userMsg });

  const asstTs = Date.now() + 1;
  const startMsg = makeAssistant([], "stop", asstTs, usage(10, 0));
  emit({ type: "message_start", message: startMsg });
  emit({ type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 0 } });

  let sent = 0;
  let fullText = "";
  const sendOne = () => {
    if (sent >= count) {
      emit({ type: "message_update", assistantMessageEvent: { type: "text_end", contentIndex: 0, content: fullText } });
      const endMsg = makeAssistant([{ type: "text", text: fullText }], "stop", asstTs, usage(10, count));
      emit({ type: "message_end", message: endMsg });
      emit({ type: "turn_end", message: endMsg, toolResults: [] });
      emit({ type: "agent_end", messages: [userMsg, endMsg] });
      isStreaming = false;
      emit({ type: "agent_settled" });
      return;
    }
    const delta = `${sent}:${(performance.timeOrigin + performance.now()).toFixed(4)}\n`;
    fullText += delta;
    sent += 1;
    emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta } });
    slowTimer = setTimeout(sendOne, intervalMs);
  };
  slowTimer = setTimeout(sendOne, intervalMs);
}

function runPrompt(message) {
  if (message.startsWith("burst:")) {
    runBurstPrompt(message);
    return;
  }

  isStreaming = true;
  const userTs = Date.now();
  const userMsg = { role: "user", content: [{ type: "text", text: message }], timestamp: userTs };
  appendEntry({ type: "message", message: userMsg });
  emit({ type: "agent_start" });
  emit({ type: "turn_start" });
  emit({ type: "message_start", message: userMsg });
  emit({ type: "message_end", message: userMsg });

  if (message.toLowerCase().includes("slow")) {
    const asstTs = Date.now() + 1;
    let text = "";
    let word = 0;
    const startMsg = makeAssistant([], "stop", asstTs, usage(12, 0));
    emit({ type: "message_start", message: startMsg });
    emit({ type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 0 } });

    const finishAborted = () => {
      if (slowTimer) clearTimeout(slowTimer);
      slowTimer = null;
      abortRun = null;
      const endMsg = makeAssistant([{ type: "text", text }], "aborted", asstTs, usage(12, word), "aborted");
      appendEntry({ type: "message", message: endMsg });
      emit({ type: "message_end", message: endMsg });
      emit({ type: "turn_end", message: endMsg, toolResults: [] });
      emit({ type: "agent_end", messages: [userMsg, endMsg] });
      isStreaming = false;
      emit({ type: "agent_settled" });
    };
    abortRun = finishAborted;

    const tick = () => {
      if (!isStreaming) return;
      const delta = `word${word++} `;
      text += delta;
      emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta } });
      if (word < 300) slowTimer = setTimeout(tick, 20);
      else finishAborted();
    };
    slowTimer = setTimeout(tick, 10);
    return;
  }

  // Standard 2-step turn with reasoning, text, and a `read` tool call.
  const t1 = Date.now() + 1;
  const u1 = usage(20, 15, 5);
  const callId = "call_fake_read_1";
  const toolCall = { type: "toolCall", id: callId, name: "read", arguments: { path: "calc.py" } };
  const asst1Start = makeAssistant([], "stop", t1, usage(20, 0));
  emit({ type: "message_start", message: asst1Start });
  emit({ type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } });
  emit({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "Checking calc.py." } });
  emit({ type: "message_update", assistantMessageEvent: { type: "thinking_end", contentIndex: 0, content: "Checking calc.py." } });
  emit({ type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 1 } });
  emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "Reading calc.py." } });
  emit({ type: "message_update", assistantMessageEvent: { type: "text_end", contentIndex: 1, content: "Reading calc.py." } });
  emit({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 2, id: callId, toolName: "read" } });
  emit({ type: "message_update", assistantMessageEvent: { type: "toolcall_delta", contentIndex: 2, delta: '{"path":"calc.py"}' } });
  emit({ type: "message_update", assistantMessageEvent: { type: "toolcall_end", contentIndex: 2, toolCall } });
  const asst1End = makeAssistant(
    [
      { type: "thinking", thinking: "Checking calc.py." },
      { type: "text", text: "Reading calc.py." },
      toolCall,
    ],
    "toolUse",
    t1,
    u1,
    "tool_use",
  );
  appendEntry({ type: "message", message: asst1End });
  emit({ type: "message_end", message: asst1End });

  const toolText = "def add(a, b):\n    return a + b\n";
  emit({ type: "tool_execution_start", toolCallId: callId, toolName: "read", args: { path: "calc.py" } });
  emit({ type: "tool_execution_end", toolCallId: callId, toolName: "read", result: { content: [{ type: "text", text: toolText }] }, isError: false });
  const toolRes = {
    role: "toolResult",
    toolCallId: callId,
    toolName: "read",
    content: [{ type: "text", text: toolText }],
    isError: false,
    timestamp: Date.now() + 2,
  };
  appendEntry({ type: "message", message: toolRes });
  emit({ type: "message_start", message: toolRes });
  emit({ type: "message_end", message: toolRes });
  emit({ type: "turn_end", message: asst1End, toolResults: [toolRes] });

  const t2 = Date.now() + 3;
  const u2 = usage(30, 12, 0);
  emit({ type: "turn_start" });
  emit({ type: "message_start", message: makeAssistant([], "stop", t2, usage(30, 0)) });
  emit({ type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 0 } });
  emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "calc.py defines add and sub." } });
  emit({ type: "message_update", assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "calc.py defines add and sub." } });
  const asst2End = makeAssistant([{ type: "text", text: "calc.py defines add and sub." }], "stop", t2, u2, "stop");
  appendEntry({ type: "message", message: asst2End });
  emit({ type: "message_end", message: asst2End });
  emit({ type: "turn_end", message: asst2End, toolResults: [] });
  emit({ type: "agent_end", messages: [userMsg, asst1End, toolRes, asst2End] });
  isStreaming = false;
  emit({ type: "agent_settled" });
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let cmd;
  try {
    cmd = JSON.parse(line);
  } catch {
    return;
  }
  const { id, type } = cmd;
  // Tests read which RPC commands the bridge sent.
  if (process.env.FAKE_PI_LOG) appendFileSync(process.env.FAKE_PI_LOG, `${line}\n`);
  const ok = (data) => emit({ type: "response", id, command: type, success: true, ...(data !== undefined ? { data } : {}) });
  const fail = (error) => emit({ type: "response", id, command: type, success: false, error });

  switch (type) {
    case "get_state":
      ok({
        model: activeModel,
        thinkingLevel,
        isStreaming,
        isCompacting: false,
        sessionFile,
        sessionId,
        messageCount: 0,
        pendingMessageCount: 0,
      });
      break;
    case "get_available_models":
      ok({ models: MODELS });
      break;
    case "get_available_thinking_levels":
      ok({ levels: ["off", "low", "medium", "high"] });
      break;
    case "get_commands":
      ok({
        commands: [
          { name: "init", description: "Initialize project", source: "prompt", sourceInfo: { path: join(cwd, "init.md") } },
        ],
      });
      break;
    case "set_model": {
      const found = MODELS.find((m) => m.provider === cmd.provider && m.id === cmd.modelId);
      if (!found) {
        fail(`Unknown model: ${cmd.provider}/${cmd.modelId}`);
        break;
      }
      activeModel = found;
      ok(found);
      break;
    }
    case "set_thinking_level":
      thinkingLevel = cmd.level;
      ok();
      break;
    case "set_session_name":
      appendEntry({ type: "session_info", name: cmd.name });
      ok();
      break;
    case "prompt":
      // As Pi's `prompt`: an extension command runs at once, even mid-run; anything else queues while streaming.
      if (cmd.message.startsWith("/ext")) {
        if (cmd.message.startsWith("/ext-boom")) emit({ type: "extension_error", extensionPath: "/ext/boom.ts", event: "command:ext-boom", error: "boom" });
        ok({ disposition: "handled" });
        break;
      }
      if (isStreaming) {
        if (cmd.streamingBehavior) ok({ disposition: "queued" });
        else fail("Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.");
        break;
      }
      ok({ disposition: "started" });
      queueMicrotask(() => runPrompt(cmd.message));
      break;
    case "steer":
    case "follow_up":
      // Pi refuses extension commands here (`agent-session.js` `_throwIfExtensionCommand`).
      if (cmd.message.startsWith("/ext")) fail(`Extension command "${cmd.message}" cannot be queued`);
      else ok({ disposition: "queued" });
      break;
    case "abort":
      if (abortRun) abortRun();
      ok();
      break;
    default:
      fail(`Unsupported command: ${type}`);
  }
});
rl.on("close", () => {
  if (slowTimer) clearTimeout(slowTimer);
  process.exit(0);
});

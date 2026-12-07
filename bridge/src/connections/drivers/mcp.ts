// Generic MCP (Model Context Protocol) driver supporting stdio and streamable-HTTP transports.
//
// Config (stdio):
//   transport   — "stdio" (optional if command is set)
//   command     — Executable to spawn
//   args        — Argument array (optional)
//   env         — Extra environment variables (optional)
//   cwd         — Working directory (optional, defaults to workspace cwd)
//   timeout_ms  — Per-request timeout in ms (default 30_000)
//
// Config (streamable HTTP):
//   transport   — "http" (optional if url is set)
//   url         — MCP endpoint URL
//   token       — Bearer token (optional)
//   headers     — Extra HTTP headers (optional)
//   timeout_ms  — Per-request timeout in ms (default 30_000)
//
// Both: read_tools — the tools `pull` may call (each must also be annotated `readOnlyHint: true`);
// any other tool goes through push and its policy gate.

import { DEFAULT_INHERITED_ENV_VARS } from "@modelcontextprotocol/sdk/client/stdio.js";
import { resolve } from "node:path";
import type { Driver, DriverContext, DriverRequest, DriverResult } from "../types";
import { fitJsonString, jsonBytes } from "./json-cap";

const PROTOCOL_VERSION = "2025-03-26";
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_PAGES = 20;
// A pull or push result or error larger than this many UTF-8 bytes of JSON comes back cut to its start.
const MAX_RESULT_BYTES = 64_000;

type JsonRpcResponse = {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
};

type McpTool = {
  name: string;
  description?: string;
  inputSchema?: unknown;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
};

type InitializeResult = {
  protocolVersion?: string;
  capabilities?: Record<string, unknown>;
  serverInfo?: Record<string, unknown>;
  instructions?: string;
};

type McpTransport = {
  request<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  notify(method: string, params?: Record<string, unknown>): Promise<void>;
  setProtocolVersion?(version: string): void;
  close(): Promise<void>;
};

export const mcpDriver: Driver = {
  async run(request: DriverRequest, context: DriverContext): Promise<DriverResult> {
    let transport: McpTransport | undefined;
    try {
      transport = createTransport(request.config, context);
      const init = await initialize(transport);
      switch (request.op) {
        case "test":
          return {
            ok: true,
            data: {
              protocolVersion: init.protocolVersion,
              serverInfo: init.serverInfo,
              capabilities: init.capabilities ?? {},
              ...(init.instructions ? { instructions: init.instructions } : {}),
            },
          };
        case "inspect":
          return { ok: true, data: await runInspect(transport, init, request.args) };
        case "pull":
          return { ok: true, data: capResult(await runPull(transport, request.config, request.args)) };
        case "push":
          return { ok: true, data: capResult(await runPush(transport, request.args)) };
      }
    } catch (error) {
      return { ok: false, error: fitJsonString(error instanceof Error ? error.message : String(error), MAX_RESULT_BYTES, "head") };
    } finally {
      await transport?.close().catch(() => {});
    }
  },
};

async function initialize(transport: McpTransport): Promise<InitializeResult> {
  const result = await transport.request<InitializeResult>("initialize", {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: "daisy-bloom", version: "1.0.0" },
  });
  if (typeof result?.protocolVersion === "string") {
    transport.setProtocolVersion?.(result.protocolVersion);
  }
  await transport.notify("notifications/initialized");
  return result ?? {};
}

async function runInspect(transport: McpTransport, init: InitializeResult, args: Record<string, unknown>): Promise<unknown> {
  const limit = positiveInt(args.limit);
  const target = typeof args.target === "string" ? args.target.trim() : "";
  const caps = init.capabilities ?? {};

  if (!target) {
    const tools = await listPaginated<McpTool>(transport, "tools/list", "tools", limit);
    const out: Record<string, unknown> = { serverInfo: init.serverInfo, tools };
    if (caps.resources) out.resources = await listPaginated(transport, "resources/list", "resources", limit);
    if (caps.prompts) out.prompts = await listPaginated(transport, "prompts/list", "prompts", limit);
    return out;
  }

  if (target === "tools") return { tools: await listPaginated<McpTool>(transport, "tools/list", "tools", limit) };
  if (target === "resources") return { resources: await listPaginated(transport, "resources/list", "resources", limit) };
  if (target === "prompts") return { prompts: await listPaginated(transport, "prompts/list", "prompts", limit) };

  const toolName = target.startsWith("tool:") ? target.slice("tool:".length) : target;
  const tools = await listPaginated<McpTool>(transport, "tools/list", "tools");
  const found = tools.find((tool) => tool.name === toolName);
  if (!found) {
    const known = tools.map((tool) => tool.name).join(", ") || "none";
    throw new Error(`MCP tool ${JSON.stringify(toolName)} not found (available: ${known}).`);
  }
  return found;
}

async function runPull(transport: McpTransport, config: Record<string, unknown>, args: Record<string, unknown>): Promise<unknown> {
  const resource = typeof args.resource === "string" ? args.resource.trim() : "";
  if (!resource) {
    throw new Error("MCP pull requires resource (an MCP resource URI like file://... or a read-only MCP tool name).");
  }

  // Read an MCP resource when given a URI or explicit "resource:<uri>".
  if (resource.startsWith("resource:") || /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(resource)) {
    const uri = resource.startsWith("resource:") ? resource.slice("resource:".length) : resource;
    return transport.request("resources/read", { uri });
  }

  // Otherwise treat resource as a read-only MCP tool name. `readOnlyHint` is the server's claim, so
  // only tools the connection lists in `read_tools` skip the push policy gate; MCP assumes a tool
  // without `readOnlyHint: true` may write, so those must also carry it.
  const readTools = Array.isArray(config.read_tools) ? config.read_tools : [];
  if (!readTools.includes(resource)) {
    throw new Error(`MCP tool ${JSON.stringify(resource)} is not in this connection's config.read_tools; use platform_push so the connection's policy gate applies.`);
  }
  const tools = await listPaginated<McpTool>(transport, "tools/list", "tools");
  const meta = tools.find((tool) => tool.name === resource);
  if (meta?.annotations?.readOnlyHint !== true) {
    throw new Error(`MCP tool ${JSON.stringify(resource)} is not marked read-only (readOnlyHint); use platform_push so the connection's policy gate applies.`);
  }

  const toolArgs = parseToolArguments(args.arguments ?? args.query, "query");
  return callTool(transport, resource, toolArgs);
}

async function runPush(transport: McpTransport, args: Record<string, unknown>): Promise<unknown> {
  const action = typeof args.action === "string" ? args.action.trim() : "";
  if (!action) throw new Error("MCP push requires action (the MCP tool name to call).");
  const toolArgs = parseToolArguments(args.payload, "input");
  return callTool(transport, action, toolArgs);
}

async function callTool(transport: McpTransport, name: string, toolArgs: Record<string, unknown>): Promise<unknown> {
  const result = await transport.request<{ content?: unknown[]; structuredContent?: unknown; isError?: boolean }>("tools/call", {
    name,
    arguments: toolArgs,
  });
  if (result?.isError) {
    throw new Error(extractToolError(result) || `MCP tool ${JSON.stringify(name)} returned an error.`);
  }
  return result;
}

async function listPaginated<T = unknown>(
  transport: McpTransport,
  method: string,
  field: string,
  limit?: number,
): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const reply = await transport.request<Record<string, unknown>>(method, cursor ? { cursor } : {});
    const batch = Array.isArray(reply?.[field]) ? (reply[field] as T[]) : [];
    items.push(...batch);
    if (limit !== undefined && items.length >= limit) return items.slice(0, limit);
    cursor = typeof reply?.nextCursor === "string" && reply.nextCursor ? reply.nextCursor : undefined;
    if (!cursor) break;
  }
  return items;
}

function createTransport(config: Record<string, unknown>, context: DriverContext): McpTransport {
  const timeoutMs = typeof config.timeout_ms === "number" && config.timeout_ms > 0 ? config.timeout_ms : DEFAULT_TIMEOUT_MS;
  const kind = typeof config.transport === "string" ? config.transport.trim().toLowerCase() : "";
  if (kind === "stdio" || (!kind && typeof config.command === "string" && config.command.trim())) {
    return createStdioTransport(config, context, timeoutMs);
  }
  if (kind === "http" || kind === "streamable-http" || (!kind && typeof config.url === "string" && config.url.trim())) {
    return createHttpTransport(config, context, timeoutMs);
  }
  throw new Error("MCP config requires either command (for stdio) or url (for streamable HTTP).");
}

function createStdioTransport(config: Record<string, unknown>, context: DriverContext, timeoutMs: number): McpTransport {
  const command = typeof config.command === "string" ? config.command.trim() : "";
  if (!command) throw new Error("MCP stdio config requires config.command.");
  const args = Array.isArray(config.args) ? config.args.map((arg) => String(arg)) : [];
  const inheritedKeys = process.platform === "win32" ? DEFAULT_INHERITED_ENV_VARS : ["PATH", "HOME", "USER", "LANG", "TMPDIR"];
  const env: Record<string, string> = {};
  for (const key of inheritedKeys) {
    const value = context.env[key];
    // Like the MCP SDK's getDefaultEnvironment, do not pass exported shell functions.
    if (value !== undefined && !value.startsWith("()")) env[key] = value;
  }
  if (config.env && typeof config.env === "object" && !Array.isArray(config.env)) {
    for (const [key, value] of Object.entries(config.env)) {
      if (typeof value === "string") env[key] = value;
    }
  }
  const cwd = typeof config.cwd === "string" && config.cwd.trim() ? resolve(context.cwd, config.cwd.trim()) : context.cwd;

  let child: Bun.Subprocess<"pipe", "pipe", "pipe">;
  try {
    child = Bun.spawn([command, ...args], {
      cwd,
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (error) {
    throw new Error(`Could not start MCP server ${JSON.stringify(command)}: ${error instanceof Error ? error.message : String(error)}`);
  }

  let nextId = 1;
  const lifetime = new AbortController();
  let stderrTail = "";
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();

  const endTransport = (reason: string) => {
    if (lifetime.signal.aborted) return;
    lifetime.abort(new Error(reason));
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      pending.delete(id);
    }
  };

  // Capture stderr in background so exit errors have diagnostics.
  const stderrDone = (async () => {
    const reader = child.stderr.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        stderrTail = (stderrTail + decoder.decode(value, { stream: true })).slice(-2000);
      }
    } catch {
      // Stream closed.
    }
  })();

  // Read newline-delimited JSON-RPC messages from stdout.
  const stdoutDone = (async () => {
    const reader = child.stdout.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        for (let newline = buffer.indexOf("\n"); newline !== -1; newline = buffer.indexOf("\n")) {
          const line = buffer.slice(0, newline).replace(/\r$/, "").trim();
          buffer = buffer.slice(newline + 1);
          if (!line) continue;
          const message = safeJsonParse(line) as JsonRpcResponse | undefined;
          if (!message || typeof message.id !== "number") continue;
          // Skip server-initiated requests (which have a method and no result/error).
          if ("method" in message && message.result === undefined && message.error === undefined) continue;
          const entry = pending.get(message.id);
          if (!entry) continue;
          pending.delete(message.id);
          clearTimeout(entry.timer);
          if (message.error) {
            entry.reject(new Error(formatRpcError(message.error)));
          } else {
            entry.resolve(message.result);
          }
        }
      }
    } catch (error) {
      endTransport(`MCP stdio read error: ${error instanceof Error ? error.message : String(error)}`);
    }
  })();

  child.exited.then(async (code) => {
    await Promise.all([stdoutDone, stderrDone]);
    const detail = stderrTail.trim();
    endTransport(detail ? `MCP server exited with code ${code}: ${detail}` : `MCP server exited with code ${code}.`);
  });

  const onAbort = () => {
    endTransport("MCP request aborted.");
    try { child.kill(); } catch { /* already dead */ }
  };
  context.signal?.addEventListener("abort", onAbort, { once: true });

  return {
    request<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
      if (lifetime.signal.aborted) return Promise.reject(lifetime.signal.reason);
      if (context.signal?.aborted) return Promise.reject(new Error("MCP request aborted."));
      const id = nextId++;
      return new Promise<T>((resolvePromise, rejectPromise) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          rejectPromise(new Error(`MCP request ${method} timed out after ${timeoutMs}ms.`));
        }, timeoutMs);
        pending.set(id, { resolve: resolvePromise as (value: unknown) => void, reject: rejectPromise, timer });
        const payload = JSON.stringify({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) });
        try {
          child.stdin.write(`${payload}\n`);
        } catch (error) {
          clearTimeout(timer);
          pending.delete(id);
          rejectPromise(new Error(`Failed to write to MCP server stdin: ${error instanceof Error ? error.message : String(error)}`));
        }
      });
    },
    async notify(method: string, params?: Record<string, unknown>): Promise<void> {
      lifetime.signal.throwIfAborted();
      const payload = JSON.stringify({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) });
      child.stdin.write(`${payload}\n`);
    },
    async close(): Promise<void> {
      context.signal?.removeEventListener("abort", onAbort);
      endTransport("MCP stdio transport closed.");
      try { child.stdin.end(); } catch { /* ignore */ }
      try { child.kill(); } catch { /* ignore */ }
      await Promise.race([Promise.allSettled([child.exited, stdoutDone, stderrDone]), Bun.sleep(250)]);
    },
  };
}

function createHttpTransport(config: Record<string, unknown>, context: DriverContext, timeoutMs: number): McpTransport {
  const url = typeof config.url === "string" ? config.url.trim() : "";
  if (!url) throw new Error("MCP HTTP config requires config.url.");
  const baseHeaders = buildHttpHeaders(config);
  let nextId = 1;
  let sessionId: string | undefined;
  let protocolVersion: string | undefined;

  const requestHeaders = (): Record<string, string> => ({
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...baseHeaders,
    ...(sessionId ? { "mcp-session-id": sessionId } : {}),
    ...(protocolVersion ? { "mcp-protocol-version": protocolVersion } : {}),
  });

  const post = async (body: Record<string, unknown>): Promise<Response> => {
    const signal = combineSignals(context.signal, timeoutMs);
    const response = await fetch(url, { method: "POST", headers: requestHeaders(), body: JSON.stringify(body), signal, redirect: "error" });
    const nextSession = response.headers.get("mcp-session-id");
    if (nextSession) sessionId = nextSession;
    return response;
  };

  return {
    setProtocolVersion(version: string) {
      protocolVersion = version;
    },
    async request<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
      const id = nextId++;
      const response = await post({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) });
      const contentType = response.headers.get("content-type") ?? "";
      if (!response.ok) {
        const text = await response.text();
        throw new Error(`MCP HTTP ${method} failed (${response.status}): ${text.trim().slice(0, 500) || response.statusText}`);
      }
      const message = contentType.includes("text/event-stream")
        ? await readMcpSseResponse(response, id)
        : (await response.json() as JsonRpcResponse | undefined);
      if (message?.id !== id || (message.result === undefined && message.error === undefined)) {
        throw new Error(`MCP HTTP ${method} returned no JSON-RPC response for id ${id}.`);
      }
      if (message.error) throw new Error(formatRpcError(message.error));
      return message.result as T;
    },
    async notify(method: string, params?: Record<string, unknown>): Promise<void> {
      const response = await post({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) });
      if (!response.ok && response.status !== 202 && response.status !== 204) {
        const text = await response.text();
        throw new Error(`MCP HTTP ${method} notification failed (${response.status}): ${text.trim().slice(0, 500)}`);
      }
    },
    async close(): Promise<void> {
      if (!sessionId) return;
      await fetch(url, { method: "DELETE", headers: requestHeaders(), signal: AbortSignal.timeout(5_000), redirect: "error" })
        .then((response) => response.body?.cancel()).catch(() => {});
    },
  };
}

async function readMcpSseResponse(response: Response, expectedId: number): Promise<JsonRpcResponse | undefined> {
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return undefined;
      const events = (buffer + decoder.decode(value, { stream: true })).split(/\r?\n\r?\n/);
      buffer = events.pop() ?? "";
      for (const event of events) {
        const data = event.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5)).join("\n");
        const message = safeJsonParse(data) as JsonRpcResponse | undefined;
        if (message?.id === expectedId && (message.result !== undefined || message.error !== undefined)) return message;
      }
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

function buildHttpHeaders(config: Record<string, unknown>): Record<string, string> {
  const headers: Record<string, string> = {};
  if (config.headers && typeof config.headers === "object" && !Array.isArray(config.headers)) {
    for (const [key, value] of Object.entries(config.headers as Record<string, unknown>)) {
      if (typeof value === "string") headers[key] = value;
    }
  }
  const hasAuth = Object.keys(headers).some((key) => key.toLowerCase() === "authorization");
  if (!hasAuth && typeof config.token === "string" && config.token) {
    headers.authorization = `Bearer ${config.token}`;
  }
  return headers;
}

function parseToolArguments(value: unknown, textKey: string): Record<string, unknown> {
  if (value === undefined || value === null || value === "") return {};
  if (typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value === "string") {
    const parsed = safeJsonParse(value);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    return { [textKey]: value };
  }
  return { [textKey]: value };
}

function extractToolError(result: { content?: unknown[] }): string {
  if (!Array.isArray(result.content)) return "";
  return result.content
    .map((item) => (item && typeof item === "object" && "text" in item && typeof item.text === "string" ? item.text : ""))
    .filter(Boolean)
    .join("\n")
    .trim();
}

function capResult(result: unknown): unknown {
  const totalBytes = jsonBytes(result);
  if (totalBytes <= MAX_RESULT_BYTES) return result;
  const wrapper = { truncated: true, total_bytes: totalBytes, text: "" };
  // The wrapper's empty `""` already counts the quotes `fitJsonString` budgets for.
  return { ...wrapper, text: fitJsonString(JSON.stringify(result), MAX_RESULT_BYTES - jsonBytes(wrapper) + 2, "head") };
}

function formatRpcError(error: { code?: number; message?: string; data?: unknown }): string {
  const code = error.code !== undefined ? ` (${error.code})` : "";
  const msg = error.message ?? "JSON-RPC error";
  return `MCP error${code}: ${msg}`;
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

function combineSignals(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

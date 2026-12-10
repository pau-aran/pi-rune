import { closeSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { summarize } from "./connections/catalog";
import { gatedPush } from "./connections/policy";
import { runDriver } from "./connections/runner";
import { loadConnections } from "./connections/store";
import type { DriverResult } from "./connections/types";
import { daisyBloomDirectory } from "./daisy-bloom-directory";
import type { components } from "./opencode-api";
import { parseSessionStatusFilter } from "./session/status";

type Schemas = components["schemas"];

/** Injectable IO hooks for `runSessionCli` (defaults to process stdio/env/cwd). */
export type SessionCliIo = {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  readStdin?: () => Promise<string>;
};

type BridgeConnection = {
  url: string;
  authHeader?: string;
};

class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
  }
}

class CliRuntimeError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;
  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

const SHARED_OPTIONS = {
  url: { type: "string" as const },
  "service-file": { type: "string" as const },
  help: { type: "boolean" as const, short: "h", default: false },
};

const SESSION_HELP = [
  "Usage: daisy-bloom session <command> [options]",
  "",
  "Commands:",
  "  list [--parent <id|current|root>] [--cwd <dir>] [--status <states>]",
  "  get [<id>]",
  "  new [--cwd <dir>] [--title <title>] [--parent <id|none>] [--prompt <text>]",
  "      [--wait] [--timeout <ms>] [--until <states>] [--no-open] [--focus] [--model <provider/model>]",
  "  prompt <id> <text|-> [--wait] [--timeout <ms>] [--until <states>]",
  "  wait <id> [--until <states>] [--timeout <ms>]",
  "  read <id> [--lines <n>] [--all]",
  "  stop <id>",
  "  open <id> [--focus]",
  "",
  "Global options:",
  "  --url <url>             Bridge base URL (or DAISY_BLOOM_URL)",
  "  --service-file <path>   Bridge service.json path (or DAISY_BLOOM_SERVICE_FILE)",
].join("\n");

/** Execute `daisy-bloom session ...` and return the process exit code (0 ok, 1 runtime error, 2 usage error). */
export async function runSessionCli(args: string[], io: SessionCliIo = {}): Promise<number> {
  const env = io.env ?? process.env;
  const cwd = io.cwd ?? process.cwd();
  const stdout = io.stdout ?? (text => { process.stdout.write(text); });
  const stderr = io.stderr ?? (text => { process.stderr.write(text); });
  const readStdin = io.readStdin ?? (() => Bun.stdin.text());

  const [subcommand, ...rest] = args;
  if (!subcommand || subcommand === "--help" || subcommand === "-h" || subcommand === "help") {
    stdout(`${SESSION_HELP}\n`);
    return 0;
  }

  try {
    const result = await dispatchSessionCommand(subcommand, rest, { env, cwd, readStdin });
    if (result === "help") {
      stdout(`${SESSION_HELP}\n`);
      return 0;
    }
    stdout(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  } catch (error) {
    if (error instanceof CliUsageError) {
      stderr(`${JSON.stringify({ ok: false, error: "invalid_arguments", message: error.message })}\n`);
      return 2;
    }
    if (error instanceof CliRuntimeError) {
      stderr(`${JSON.stringify({ ok: false, error: error.code, message: error.message, ...error.details })}\n`);
      return 1;
    }
    const message = error instanceof Error ? error.message : String(error);
    stderr(`${JSON.stringify({ ok: false, error: "cli_error", message })}\n`);
    return 1;
  }
}

async function dispatchSessionCommand(
  subcommand: string,
  args: string[],
  ctx: { env: NodeJS.ProcessEnv; cwd: string; readStdin: () => Promise<string> },
): Promise<unknown> {
  switch (subcommand) {
    case "list": return runList(args, ctx);
    case "get": return runGet(args, ctx);
    case "new": return runNew(args, ctx);
    case "prompt": return runPrompt(args, ctx);
    case "wait": return runWait(args, ctx);
    case "read": return runRead(args, ctx);
    case "stop": return runStop(args, ctx);
    case "open": return runOpen(args, ctx);
    default: throw new CliUsageError(`Unknown session command: ${subcommand}`);
  }
}

async function runList(args: string[], ctx: { env: NodeJS.ProcessEnv; cwd: string }) {
  const { values, positionals } = parseOptions(args, {
    ...SHARED_OPTIONS,
    parent: { type: "string" },
    cwd: { type: "string" },
    status: { type: "string" },
  });
  if (values.help) return "help";
  if (positionals.length > 0) throw new CliUsageError(`Unexpected arguments for list: ${positionals.join(" ")}`);

  const query = new URLSearchParams();
  if (values.parent !== undefined) {
    if (values.parent === "current") {
      const current = callerSessionId(ctx.env);
      if (!current) throw new CliUsageError("--parent current requires DAISY_BLOOM_SESSION_ID to be set");
      query.set("parentID", current);
    } else if (values.parent === "root" || values.parent === "none" || values.parent === "null") {
      query.set("parentID", "null");
    } else {
      query.set("parentID", values.parent);
    }
  }
  if (values.cwd !== undefined) query.set("directory", resolve(ctx.cwd, values.cwd));
  if (values.status !== undefined) {
    if (!parseSessionStatusFilter([values.status])) throw new CliUsageError(`Invalid --status filter: ${values.status}`);
    query.set("status", values.status);
  }

  const conn = discoverBridge(values, ctx.env);
  const suffix = query.size > 0 ? `?${query.toString()}` : "";
  return requestJson(conn, "GET", `/api/pi/sessions${suffix}`);
}

async function runGet(args: string[], ctx: { env: NodeJS.ProcessEnv }) {
  const { values, positionals } = parseOptions(args, SHARED_OPTIONS);
  if (values.help) return "help";
  if (positionals.length > 1) throw new CliUsageError("Usage: daisy-bloom session get [<id>]");
  const sessionID = positionals[0] ?? callerSessionId(ctx.env);
  if (!sessionID) throw new CliUsageError("Missing session ID (pass <id> or set DAISY_BLOOM_SESSION_ID)");

  const conn = discoverBridge(values, ctx.env);
  return requestJson(conn, "GET", `/api/pi/sessions/${encodeURIComponent(sessionID)}`);
}

async function runNew(args: string[], ctx: { env: NodeJS.ProcessEnv; cwd: string; readStdin: () => Promise<string> }) {
  const { values, positionals } = parseOptions(args, {
    ...SHARED_OPTIONS,
    cwd: { type: "string" },
    title: { type: "string" },
    parent: { type: "string" },
    prompt: { type: "string" },
    wait: { type: "boolean", default: false },
    timeout: { type: "string" },
    until: { type: "string" },
    "no-open": { type: "boolean", default: false },
    focus: { type: "boolean", default: false },
    model: { type: "string" },
  });
  if (values.help) return "help";
  if (positionals.length > 0) throw new CliUsageError(`Unexpected arguments for new: ${positionals.join(" ")}`);

  if (!values.prompt && (values.wait || values.timeout !== undefined || values.until !== undefined)) {
    throw new CliUsageError("--wait, --timeout, and --until require --prompt on session new");
  }
  const timeoutMs = parsePositiveIntFlag("--timeout", values.timeout);
  const until = parseUntilFlag(values.until);
  const model = parseModelFlag(values.model);
  const promptText = values.prompt === "-" ? await ctx.readStdin() : values.prompt;
  if (promptText !== undefined && !promptText.trim()) throw new CliUsageError("--prompt must not be empty");

  const directory = values.cwd ? resolve(ctx.cwd, values.cwd) : resolve(ctx.cwd);
  const parentID = resolveParentFlag(values.parent, ctx.env);

  const conn = discoverBridge(values, ctx.env);
  const created = await requestJson<{ data: Schemas["Session.Info"] }>(conn, "POST", "/api/session", {
    location: { directory },
    ...(values.title?.trim() ? { title: values.title.trim() } : {}),
    ...(parentID ? { parentID } : {}),
    ...(model ? { model } : {}),
  });
  const sessionID = created.data.id;

  const opened = !values["no-open"];
  if (opened) {
    await requestJson(conn, "POST", `/api/pi/sessions/${encodeURIComponent(sessionID)}/open`, { focus: values.focus });
  }

  let promptResult: Record<string, unknown> | undefined;
  if (promptText !== undefined) {
    promptResult = await requestJson<Record<string, unknown>>(
      conn,
      "POST",
      `/api/pi/sessions/${encodeURIComponent(sessionID)}/prompt`,
      {
        text: promptText,
        wait: values.wait,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(until ? { until } : {}),
      },
    );
  }

  const details = await requestJson<{ session: Record<string, unknown> }>(
    conn,
    "GET",
    `/api/pi/sessions/${encodeURIComponent(sessionID)}`,
  );

  return {
    ok: true,
    session: details.session,
    opened,
    focus: opened && values.focus,
    ...(promptResult
      ? {
        prompted: true,
        messageID: promptResult.messageID,
        status: promptResult.status,
        unseen: promptResult.unseen,
        pendingForms: promptResult.pendingForms,
        ...(promptResult.outcome !== undefined ? { outcome: promptResult.outcome } : {}),
        ...(promptResult.lastReply !== undefined ? { lastReply: promptResult.lastReply } : {}),
      }
      : { prompted: false }),
  };
}

async function runPrompt(args: string[], ctx: { env: NodeJS.ProcessEnv; readStdin: () => Promise<string> }) {
  const { values, positionals } = parseOptions(args, {
    ...SHARED_OPTIONS,
    wait: { type: "boolean", default: false },
    timeout: { type: "string" },
    until: { type: "string" },
  });
  if (values.help) return "help";
  if (positionals.length < 2) throw new CliUsageError("Usage: daisy-bloom session prompt <id> <text|-> [--wait] [--timeout <ms>]");
  const [sessionID, ...textParts] = positionals;
  const rawText = textParts.join(" ");
  const text = rawText === "-" ? await ctx.readStdin() : rawText;
  if (!text.trim()) throw new CliUsageError("Prompt text must not be empty");
  const timeoutMs = parsePositiveIntFlag("--timeout", values.timeout);
  const until = parseUntilFlag(values.until);

  const conn = discoverBridge(values, ctx.env);
  return requestJson(conn, "POST", `/api/pi/sessions/${encodeURIComponent(sessionID!)}/prompt`, {
    text,
    wait: values.wait,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(until ? { until } : {}),
  });
}

async function runWait(args: string[], ctx: { env: NodeJS.ProcessEnv }) {
  const { values, positionals } = parseOptions(args, {
    ...SHARED_OPTIONS,
    until: { type: "string" },
    timeout: { type: "string" },
  });
  if (values.help) return "help";
  if (positionals.length !== 1) throw new CliUsageError("Usage: daisy-bloom session wait <id> [--until <states>] [--timeout <ms>]");
  const timeoutMs = parsePositiveIntFlag("--timeout", values.timeout);
  const until = parseUntilFlag(values.until);

  const conn = discoverBridge(values, ctx.env);
  return requestJson(conn, "POST", `/api/pi/sessions/${encodeURIComponent(positionals[0]!)}/wait`, {
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(until ? { until } : {}),
  });
}

async function runRead(args: string[], ctx: { env: NodeJS.ProcessEnv }) {
  const { values, positionals } = parseOptions(args, {
    ...SHARED_OPTIONS,
    lines: { type: "string" },
    all: { type: "boolean", default: false },
  });
  if (values.help) return "help";
  if (positionals.length !== 1) throw new CliUsageError("Usage: daisy-bloom session read <id> [--lines <n>] [--all]");
  const lines = parsePositiveIntFlag("--lines", values.lines);

  const query = new URLSearchParams();
  if (lines !== undefined) query.set("lines", String(lines));
  if (values.all) query.set("all", "true");
  const suffix = query.size > 0 ? `?${query.toString()}` : "";

  const conn = discoverBridge(values, ctx.env);
  return requestJson(conn, "GET", `/api/pi/sessions/${encodeURIComponent(positionals[0]!)}/read${suffix}`);
}

async function runStop(args: string[], ctx: { env: NodeJS.ProcessEnv }) {
  const { values, positionals } = parseOptions(args, SHARED_OPTIONS);
  if (values.help) return "help";
  if (positionals.length !== 1) throw new CliUsageError("Usage: daisy-bloom session stop <id>");

  const conn = discoverBridge(values, ctx.env);
  return requestJson(conn, "POST", `/api/pi/sessions/${encodeURIComponent(positionals[0]!)}/stop`, {});
}

async function runOpen(args: string[], ctx: { env: NodeJS.ProcessEnv }) {
  const { values, positionals } = parseOptions(args, {
    ...SHARED_OPTIONS,
    focus: { type: "boolean", default: false },
  });
  if (values.help) return "help";
  if (positionals.length !== 1) throw new CliUsageError("Usage: daisy-bloom session open <id> [--focus]");

  const conn = discoverBridge(values, ctx.env);
  return requestJson(conn, "POST", `/api/pi/sessions/${encodeURIComponent(positionals[0]!)}/open`, {
    focus: values.focus,
  });
}

function parseOptions<const T extends ParseArgsOptionsConfig>(args: string[], options: T) {
  try {
    return parseArgs({ args, options, allowPositionals: true });
  } catch (error) {
    throw new CliUsageError(error instanceof Error ? error.message : "Invalid arguments");
  }
}

function parsePositiveIntFlag(flag: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value)) throw new CliUsageError(`${flag} must be a positive integer`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new CliUsageError(`${flag} must be a positive integer`);
  return parsed;
}

function parseUntilFlag(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  const parsed = parseSessionStatusFilter([value]);
  if (!parsed) throw new CliUsageError(`Invalid --until states: ${value}`);
  return [...parsed];
}

function parseModelFlag(value: string | undefined): { providerID: string; id: string } | undefined {
  if (value === undefined) return undefined;
  const slash = value.indexOf("/");
  if (slash <= 0 || slash === value.length - 1) {
    throw new CliUsageError(`--model must be <provider>/<model>: ${value}`);
  }
  return { providerID: value.slice(0, slash), id: value.slice(slash + 1) };
}

function resolveParentFlag(parentFlag: string | undefined, env: NodeJS.ProcessEnv): string | undefined {
  if (parentFlag !== undefined) {
    if (parentFlag === "none" || parentFlag === "null") return undefined;
    if (!parentFlag.trim()) throw new CliUsageError("--parent must not be empty");
    return parentFlag.trim();
  }
  return callerSessionId(env);
}

function callerSessionId(env: NodeJS.ProcessEnv): string | undefined {
  return (env.DAISY_BLOOM_SESSION_ID ?? env.PI_RUNE_SESSION_ID)?.trim() || undefined;
}

/** Discover the running Daisy Bloom bridge endpoint from explicit flags, env vars, or service.json. */
export function discoverBridge(
  flags: { url?: string; "service-file"?: string },
  env: NodeJS.ProcessEnv = process.env,
): BridgeConnection {
  if (flags["service-file"]) {
    const conn = readServiceFile(flags["service-file"], true);
    if (!conn) throw new CliRuntimeError("bridge_unavailable", `Could not read service file: ${flags["service-file"]}`);
    return conn;
  }
  if (flags.url) {
    return { url: stripTrailingSlash(flags.url) };
  }
  const serviceFile = env.DAISY_BLOOM_SERVICE_FILE ?? env.PI_RUNE_SERVICE_FILE;
  if (serviceFile) {
    const conn = readServiceFile(serviceFile, false);
    if (conn) return conn;
  }
  const url = env.DAISY_BLOOM_URL ?? env.PI_RUNE_URL;
  if (url) return { url: stripTrailingSlash(url) };

  const state = env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  const candidates = env.OPENCODE_DESKTOP_SERVER_CHANNEL === "local"
    ? ["service-local.json", "service.json"]
    : ["service.json", "service-local.json"];
  let fallback: BridgeConnection | undefined;
  for (const name of candidates) {
    const file = join(state, "opencode", name);
    const parsed = readServiceFileRecord(file);
    if (!parsed) continue;
    const conn = recordToConnection(parsed);
    if (typeof parsed.pid === "number" && isPidAlive(parsed.pid)) return conn;
    fallback ??= conn;
  }
  if (fallback) return fallback;

  throw new CliRuntimeError(
    "bridge_unavailable",
    "Could not find a running Daisy Bloom bridge (set DAISY_BLOOM_URL, DAISY_BLOOM_SERVICE_FILE, or start the bridge with --service)",
  );
}

type RawServiceRecord = { url: string; password?: string; pid?: number };

function readServiceFile(path: string, strict: boolean): BridgeConnection | undefined {
  const record = readServiceFileRecord(path);
  if (!record) {
    if (strict) throw new CliRuntimeError("bridge_unavailable", `Invalid or missing service file: ${path}`);
    return undefined;
  }
  return recordToConnection(record);
}

function readServiceFileRecord(path: string): RawServiceRecord | undefined {
  try {
    const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const { url, password, pid } = raw as Record<string, unknown>;
    if (typeof url !== "string" || !url.trim()) return undefined;
    return {
      url: stripTrailingSlash(url.trim()),
      ...(typeof password === "string" && password ? { password } : {}),
      ...(typeof pid === "number" && Number.isInteger(pid) && pid > 0 ? { pid } : {}),
    };
  } catch {
    return undefined;
  }
}

function recordToConnection(record: RawServiceRecord): BridgeConnection {
  return {
    url: record.url,
    ...(record.password ? { authHeader: `Basic ${Buffer.from(`opencode:${record.password}`).toString("base64")}` } : {}),
  };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

async function requestJson<T = unknown>(
  conn: BridgeConnection,
  method: "GET" | "POST",
  pathname: string,
  body?: unknown,
): Promise<T> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (conn.authHeader) headers.Authorization = conn.authHeader;
  if (body !== undefined) headers["Content-Type"] = "application/json";

  let response: Response;
  try {
    response = await fetch(`${conn.url}${pathname}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CliRuntimeError("bridge_unreachable", `Failed to reach Daisy Bloom bridge at ${conn.url}: ${detail}`);
  }

  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    parsed = undefined;
  }

  if (!response.ok) {
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      const code = typeof record.error === "string"
        ? record.error
        : typeof record._tag === "string"
          ? record._tag
          : `http_${response.status}`;
      const message = typeof record.message === "string" ? record.message : `Bridge returned HTTP ${response.status}`;
      const { ok: _ok, error: _err, message: _msg, ...rest } = record;
      throw new CliRuntimeError(code, message, { httpStatus: response.status, ...rest });
    }
    throw new CliRuntimeError(`http_${response.status}`, text || `Bridge returned HTTP ${response.status}`, {
      httpStatus: response.status,
    });
  }

  return parsed as T;
}

const CONNECTIONS_HELP = [
  "Usage: daisy-bloom connections <command> [options]",
  "",
  "Commands:",
  "  list",
  "  test <id>",
  "  inspect <id> [--target <name>] [--limit <n>]",
  "  pull <id> [--query <sql|->] [--resource <name>] [--limit <n>] [--output-file <path>]",
  "  push <id> --action <action> [--payload <text|json|->] [--dry-run] [--yes]",
  "",
  "Options:",
  "  --cwd <dir>   Workspace whose .daisy-bloom/connections.json is merged on top of the global one",
  "  --yes         Approve a push the connection's confirm-writes policy would ask about (needs a terminal; refused in a Pi session)",
  "",
  "Connections live in <state>/daisy-bloom/connections.json (or DAISY_BLOOM_CONNECTIONS) and <cwd>/.daisy-bloom/connections.json.",
].join("\n");

/** Execute `daisy-bloom connections ...` in this process and return the exit code (0 ok, 1 failed, 2 usage error). */
export async function runConnectionsCli(args: string[], io: SessionCliIo = {}): Promise<number> {
  const env = io.env ?? process.env;
  const stdout = io.stdout ?? (text => { process.stdout.write(text); });
  const stderr = io.stderr ?? (text => { process.stderr.write(text); });
  const readStdin = io.readStdin ?? (() => Bun.stdin.text());
  const [subcommand, ...rest] = args;
  if (!subcommand || subcommand === "--help" || subcommand === "-h" || subcommand === "help") {
    stdout(`${CONNECTIONS_HELP}\n`);
    return 0;
  }
  try {
    const { values, positionals } = parseOptions(rest, {
      cwd: { type: "string" },
      target: { type: "string" },
      limit: { type: "string" },
      query: { type: "string" },
      resource: { type: "string" },
      "output-file": { type: "string" },
      action: { type: "string" },
      payload: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      yes: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    });
    if (values.help) {
      stdout(`${CONNECTIONS_HELP}\n`);
      return 0;
    }
    const cwd = resolve(io.cwd ?? process.cwd(), values.cwd ?? ".");
    // As `index.ts` places the bridge's state directory.
    const stateDirectory = daisyBloomDirectory(env.RUNE_DIRS_ROOT || env.XDG_STATE_HOME || join(homedir(), ".local", "state"));
    const loaded = loadConnections(cwd, stateDirectory, env);
    if (subcommand === "list") {
      if (positionals.length > 0) throw new CliUsageError("Usage: daisy-bloom connections list");
      stdout(`${JSON.stringify({ connections: loaded.connections.map((entry) => summarize(entry)), errors: loaded.errors }, null, 2)}\n`);
      return 0;
    }
    if (!["test", "inspect", "pull", "push"].includes(subcommand)) throw new CliUsageError(`Unknown connections command: ${subcommand}`);
    if (positionals.length !== 1) throw new CliUsageError(`Usage: daisy-bloom connections ${subcommand} <id>`);
    if (loaded.errors.length) throw new CliRuntimeError("invalid_connections_config", "Connections configuration is invalid", { errors: loaded.errors });
    const connection = loaded.connections.find((entry) => entry.id === positionals[0]);
    if (!connection) throw new CliRuntimeError("unknown_connection", `No connection ${positionals[0]}`);
    const limit = parsePositiveIntFlag("--limit", values.limit);
    const context = { cwd, env, stateDirectory };

    if (subcommand !== "push") {
      const query = values.query === "-" ? await readStdin() : values.query;
      const args = subcommand === "inspect"
        ? { target: values.target, limit }
        : subcommand === "pull" ? { query, resource: values.resource, limit, output_file: values["output-file"] } : {};
      return report(await runDriver(connection, subcommand as "test" | "inspect" | "pull", JSON.parse(JSON.stringify(args)), context));
    }
    if (!values.action) throw new CliUsageError("push needs --action");
    const raw = values.payload === "-" ? await readStdin() : values.payload;
    const payload = raw === undefined ? undefined : parseJsonOrText(raw);
    // Inside a Pi session the person approves in Daisy Bloom (`platform_push`), not through the agent's --yes.
    // Pi's bash tool runs commands detached, without a controlling terminal, so --yes also needs
    // one; it is checked apart from stdin so `--payload -` can still be piped. Windows has no
    // controlling terminal to open, so there stdin must be one. Both only stop mistakes: a shell
    // command can unset DAISY_BLOOM_SESSION_ID and fake a terminal.
    const refused = Boolean(callerSessionId(env)) || !hasControllingTerminal();
    const outcome = await gatedPush(connection, { action: values.action, payload, dryRun: values["dry-run"] }, {
      ...context,
      sessionID: callerSessionId(env) ?? "cli",
      confirm: async (prompt) => {
        stderr(`${prompt.title}\n${prompt.message}\n`);
        return values.yes && !refused;
      },
    });
    switch (outcome.type) {
      case "done": return report(outcome.result);
      case "denied": throw new CliRuntimeError("push_denied", outcome.reason);
      case "declined": throw new CliRuntimeError("push_declined", values.yes
        ? "--yes works only in a terminal outside a Pi session: from a Pi session, use the platform_push tool so the person approves"
        : "Not approved: review the push above and re-run with --yes");
    }
  } catch (error) {
    if (error instanceof CliUsageError) {
      stderr(`${JSON.stringify({ ok: false, error: "invalid_arguments", message: error.message })}\n`);
      return 2;
    }
    const code = error instanceof CliRuntimeError ? error.code : "cli_error";
    const details = error instanceof CliRuntimeError ? error.details : undefined;
    stderr(`${JSON.stringify({ ok: false, error: code, message: error instanceof Error ? error.message : String(error), ...details })}\n`);
    return 1;
  }

  function report(result: DriverResult): number {
    if (!result.ok) throw new CliRuntimeError("driver_error", result.error);
    stdout(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  }
}

/** Whether this process has a controlling terminal, whatever its stdin is (Windows: stdin is one). */
function hasControllingTerminal(): boolean {
  if (process.platform === "win32") return Boolean(process.stdin.isTTY);
  try {
    closeSync(openSync("/dev/tty", "r"));
    return true;
  } catch {
    return false;
  }
}

function parseJsonOrText(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

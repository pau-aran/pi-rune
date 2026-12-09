import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type {
  ExtensionError, JsonAgentSessionEvent, RpcCommand, RpcExtensionUIRequest, RpcExtensionUIResponse, RpcResponse, RpcSessionState,
} from "@earendil-works/pi-coding-agent";
import { piBin } from "./download";

/** An extension handler or command threw (`rpc-mode.js` `onError`); Pi's RPC types do not list it. */
export type PiExtensionErrorEvent = { type: "extension_error" } & ExtensionError;

/** A session event, an extension UI request or an extension error emitted by Pi. */
export type PiRpcEvent = JsonAgentSessionEvent | RpcExtensionUIRequest | PiExtensionErrorEvent;

/** Spawn options for one Pi RPC process. */
export type PiRpcOptions = {
  cwd: string;
  args?: readonly string[];
  bin?: string;
  env?: NodeJS.ProcessEnv;
  shutdownGraceMs?: number;
  onEvent?: (event: PiRpcEvent) => void;
};

/** Pi failed to start, exited, or closed before completing a request; stderr may contain private data. */
export class PiProcessError extends Error {
  /** Stable error identifier. */
  readonly _tag = "PiProcessError";

  constructor(
    readonly phase: "startup" | "exit" | "shutdown",
    readonly stderr: string,
    readonly code: number | null,
    readonly signal: NodeJS.Signals | null,
    cause?: unknown,
  ) {
    super(`Pi RPC process ${phase} (${signal ?? code ?? "no exit status"})`, { cause });
  }
}

/** Pi returned a failed response to a correlated command. */
export class PiRpcCommandError extends Error {
  /** Stable error identifier. */
  readonly _tag = "PiRpcCommandError";

  constructor(readonly command: RpcCommand["type"], readonly detail: string) {
    super(`Pi RPC command failed: ${command}`);
  }
}

type PiCommandSuccess<T extends RpcCommand["type"]> = Extract<RpcResponse, { command: T; success: true }>;
type PendingRequest = { command: RpcCommand["type"]; receive: (response: RpcResponse) => void; reject: (error: PiProcessError) => void };

function parsePiRecord(line: string): RpcResponse | PiRpcEvent | undefined {
  let record: unknown;
  try { record = JSON.parse(line); } catch { return; }
  if (!record || typeof record !== "object" || !("type" in record) || typeof record.type !== "string") return;
  // SAFETY: stdout belongs to the configured Pi CLI. Check the envelope, then use Pi's versioned payload types.
  return record as RpcResponse | PiRpcEvent;
}

function unwrapNpmCmdShim(cmdPath: string): { command: string; script: string } | undefined {
  let text: string;
  try { text = readFileSync(cmdPath, "utf8"); } catch { return; }
  const match = text.match(/"(?:%dp0%|%~dp0)[\\/]?([^"]+\.[cm]?js)"/i);
  if (!match?.[1]) return;
  const dir = dirname(cmdPath);
  const script = resolve(dir, match[1]);
  if (!existsSync(script)) return;
  const bundledNode = join(dir, "node.exe");
  return { command: existsSync(bundledNode) ? bundledNode : "node", script };
}

/** Resolve a Pi CLI command for spawning, unwrapping Windows npm `.cmd` shims to invoke `node` directly. */
export function resolvePiCommand(
  bin: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  args: readonly string[],
): { command: string; args: string[] } {
  if (process.platform !== "win32") return { command: bin, args: [...args] };
  if (/\.[cm]?js$/i.test(bin)) {
    return { command: "node", args: [resolve(cwd, bin), ...args] };
  }
  const hasPathSep = bin.includes("\\") || bin.includes("/");
  let resolved = hasPathSep && /\.(?:cmd|bat|exe|com)$/i.test(bin)
    ? resolve(cwd, bin)
    : Bun.which(bin, { PATH: env.PATH ?? env.Path, cwd }) ?? undefined;
  if (!resolved && bin === "pi" && env.APPDATA) {
    const npmShim = join(env.APPDATA, "npm", "pi.cmd");
    if (existsSync(npmShim)) resolved = npmShim;
  }
  if (resolved && /\.(?:cmd|bat)$/i.test(resolved)) {
    const unwrapped = unwrapNpmCmdShim(resolved);
    if (unwrapped) return { command: unwrapped.command, args: [unwrapped.script, ...args] };
    return { command: env.ComSpec ?? env.COMSPEC ?? "cmd.exe", args: ["/d", "/s", "/c", resolved, ...args] };
  }
  return { command: resolved ?? bin, args: [...args] };
}

/** One Pi subprocess with concurrent, ID-correlated JSONL requests. */
export class PiRpc {
  #child: ChildProcessWithoutNullStreams;
  #pending = new Map<string, PendingRequest>();
  #listeners = new Set<(event: PiRpcEvent) => void>();
  #idleListeners = new Set<() => void>();
  #sequence = 0;
  #running = false;
  #started = false;
  #closing = false;
  #stderr = "";
  #cause: unknown;
  #stopTimer?: ReturnType<typeof setTimeout>;
  #writeTail: Promise<unknown> = Promise.resolve();
  #ended = Promise.withResolvers<PiProcessError>();

  /** Resolves to Pi's initial state; rejects with PiProcessError if startup fails. */
  readonly ready: Promise<RpcSessionState>;

  /** Resolves after stdio drains, with a typed error unless an explicit close exited cleanly. */
  readonly exited: Promise<PiProcessError | undefined>;

  /** Start Pi; subscribe via options to see events emitted before readiness. */
  static spawn(options: PiRpcOptions): PiRpc {
    try {
      return new PiRpc(options);
    } catch (cause) {
      throw new PiProcessError("startup", "", null, null, cause);
    }
  }

  private constructor(private readonly options: PiRpcOptions) {
    const env = options.env ?? process.env;
    const bin = options.bin ?? piBin(env);
    const resolved = resolvePiCommand(bin, options.cwd, env, ["--mode", "rpc", ...(options.args ?? [])]);
    this.#child = spawn(resolved.command, resolved.args, {
      cwd: options.cwd, env, stdio: "pipe", windowsHide: true,
    });
    if (options.onEvent) this.onEvent(options.onEvent);
    this.#child.once("error", (error) => { this.#cause ??= error; });
    this.#child.stdin.on("error", (error) => { this.#cause ??= error; this.#stop(); });
    this.#child.stderr.setEncoding("utf8").on("data", (text: string) => { this.#stderr += text; });
    this.#readStdout();
    this.#child.once("close", (code, signal) => this.#finish(code, signal));
    this.exited = this.#ended.promise.then((error) =>
      error.phase === "shutdown" && error.code === 0 ? undefined : error);
    this.ready = this.#waitForStartup();
    // Direct clients may use request() as their first operation instead of awaiting ready separately.
    void this.ready.catch(() => {});
  }

  /** Whether Pi can still accept commands. */
  get acceptingRequests(): boolean {
    return !this.#closing && !this.#stopTimer && this.#child.exitCode === null && this.#child.signalCode === null;
  }

  /** Whether Pi has a pending command or a run that hasn't settled. */
  get busy(): boolean {
    return this.#running || this.#pending.size > 0;
  }

  /** Subscribe to session events and extension UI requests; returns an unsubscribe function. */
  onEvent(listener: (event: PiRpcEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  /** Subscribe to transitions from busy to idle; returns an unsubscribe function. */
  onIdle(listener: () => void): () => void {
    this.#idleListeners.add(listener);
    return () => { this.#idleListeners.delete(listener); };
  }

  /** Send a command with a client-assigned ID; rejects on command failure or process exit. */
  request<T extends RpcCommand>(command: T): Promise<PiCommandSuccess<T["type"]>> {
    if (!this.acceptingRequests) return this.#ended.promise.then((error) => { throw error; });
    const id = String(++this.#sequence);
    return new Promise((resolve, reject) => {
      this.#pending.set(id, {
        command: command.type,
        receive: (response) => {
          if (!response.success) return reject(new PiRpcCommandError(command.type, response.error));
          // SAFETY: receive is called only for this ID and command discriminant.
          resolve(response as PiCommandSuccess<T["type"]>);
        },
        reject,
      });
      void this.#write({ ...command, id });
    });
  }

  /** Reply to a Pi extension dialog using its request ID; no command response is expected. */
  async sendExtensionUIResponse(response: RpcExtensionUIResponse): Promise<void> {
    if (!await this.#write(response)) throw await this.#ended.promise;
  }

  /** Close stdin and wait for exit; force-kill only if Pi exceeds the shutdown grace period. */
  close(): Promise<PiProcessError | undefined> {
    if (this.acceptingRequests) {
      this.#closing = true;
      this.#stop();
    }
    return this.exited;
  }

  async #waitForStartup(): Promise<RpcSessionState> {
    const timer = setTimeout(() => {
      this.#cause ??= new Error("Pi RPC startup did not answer get_state within 30 seconds");
      this.#stop();
    }, 30_000);
    try {
      const { data } = await this.request({ type: "get_state" });
      this.#started = true;
      return data;
    } catch (error) {
      if (error instanceof PiProcessError) throw error;
      this.#cause ??= error;
      this.#stop();
      throw await this.#ended.promise;
    } finally {
      clearTimeout(timer);
    }
  }

  #write(record: RpcCommand | RpcExtensionUIResponse): Promise<boolean> {
    const line = JSON.stringify(record) + "\n";
    const written = this.#writeTail.then(() => {
      if (!this.acceptingRequests) return false;
      // Await each write callback before sending the next frame to respect pipe backpressure.
      return new Promise<boolean>((resolve) => this.#child.stdin.write(line, (error) => resolve(!error)));
    });
    this.#writeTail = written;
    return written;
  }

  #readStdout(): void {
    let buffer = "";
    this.#child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      buffer += chunk;
      let start = 0;
      for (let end = buffer.indexOf("\n"); end !== -1; end = buffer.indexOf("\n", start)) {
        const record = parsePiRecord(buffer.slice(start, end).replace(/\r$/, ""));
        if (record) this.#receive(record);
        start = end + 1;
      }
      buffer = buffer.slice(start);
    });
  }

  #receive(record: RpcResponse | PiRpcEvent): void {
    const wasBusy = this.busy;
    if (record.type === "response") this.#receiveResponse(record);
    else {
      if (record.type === "agent_start") this.#running = true;
      if (record.type === "agent_settled") this.#running = false;
      for (const listener of this.#listeners) listener(record);
    }
    if (wasBusy && !this.busy) for (const listener of this.#idleListeners) listener();
  }

  #receiveResponse(response: RpcResponse): void {
    if (response.id === undefined) return;
    const pending = this.#pending.get(response.id);
    if (pending?.command !== response.command) return;
    this.#pending.delete(response.id);
    // A prompt can be acknowledged before agent_start, including while its pre-run hook is blocked.
    if (response.success && response.command === "prompt" && response.data.disposition === "started") this.#running = true;
    pending.receive(response);
  }

  #stop(): void {
    if (this.#stopTimer) return;
    this.#child.stdin.end();
    this.#stopTimer = setTimeout(() => this.#child.kill("SIGKILL"), this.options.shutdownGraceMs ?? 5_000);
  }

  #finish(code: number | null, signal: NodeJS.Signals | null): void {
    clearTimeout(this.#stopTimer);
    const phase = this.#closing ? "shutdown" : this.#started ? "exit" : "startup";
    const error = new PiProcessError(phase, this.#stderr, code, signal, this.#cause);
    this.#ended.resolve(error);
    this.#closing = true;
    for (const { reject } of this.#pending.values()) reject(error);
    this.#pending.clear();
    this.#listeners.clear();
    this.#idleListeners.clear();
  }
}

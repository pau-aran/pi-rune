import { resolve } from "node:path";
import { PiRpc, type PiRpcEvent, type PiRpcOptions } from "./rpc";
import { PiSessionIndex, type PiSessionIndexOptions } from "./sessions";

/** Pool and Pi launch settings; storage flags are managed by the pool, not args. */
export type PiPoolOptions = PiSessionIndexOptions & Omit<PiRpcOptions, "cwd" | "onEvent"> & {
  maxProcesses?: number;
  idleMs?: number;
  onEvent?: (sessionId: string, event: PiRpcEvent, rpc: PiRpc) => void;
  spawnOptions?: (sessionId: string, cwd: string) => { env?: NodeJS.ProcessEnv; args?: readonly string[] } | undefined;
};

/** The process pool is shutting down and cannot acquire another session. */
export class PiPoolClosedError extends Error {
  /** Stable error identifier. */
  readonly _tag = "PiPoolClosedError";

  constructor() {
    super("Pi process pool is closed");
  }
}

type LiveSession = {
  rpc: PiRpc;
  cwd: string;
  state: "reusable" | "retiring";
  leases: number;
  lastUsed: number;
  timer?: ReturnType<typeof setTimeout>;
};
/** An acquisition waiting for a process slot; `wake` asks it to try again. */
type Waiter = { wake: () => void };

const DEFAULT_MAX_PROCESSES = 4;
const DEFAULT_IDLE_MS = 5 * 60_000;
const MAX_TIMER_MS = 2_147_483_647;
const EVICTION_GRACE_MS = 1_000;

function parsePositiveIntEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  legacyName: string,
  fallback: number,
  max: number,
  expected: string,
): number {
  const raw = env[name] ?? env[legacyName];
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  const value = /^\d+$/.test(trimmed) ? Number(trimmed) : NaN;
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new RangeError(`Invalid ${name}=${JSON.stringify(raw)}: expected ${expected}`);
  }
  return value;
}

/** Owns live Pi processes; least-recently-used idle sessions make room for new ones. */
export class PiProcessPool {
  /** The session index using the same storage precedence as this pool. */
  readonly sessions: PiSessionIndex;

  /** Effective live-process cap after constructor options and DAISY_BLOOM_MAX_PROCESSES. */
  readonly maxProcesses: number;

  /** Effective idle eviction delay (ms) after constructor options and DAISY_BLOOM_IDLE_MS. */
  readonly idleMs: number;

  #live = new Map<string, LiveSession>();
  /** Acquisitions that found every slot busy, first come first served. */
  #waiting: Waiter[] = [];
  #tail: Promise<unknown> = Promise.resolve();
  #closed?: Promise<void>;

  constructor(private readonly options: PiPoolOptions = {}) {
    const env = options.env ?? process.env;
    this.maxProcesses = options.maxProcesses ?? parsePositiveIntEnv(
      env,
      "DAISY_BLOOM_MAX_PROCESSES",
      "PI_RUNE_MAX_PROCESSES",
      DEFAULT_MAX_PROCESSES,
      Number.MAX_SAFE_INTEGER,
      "a positive integer",
    );
    this.idleMs = options.idleMs ?? parsePositiveIntEnv(
      env,
      "DAISY_BLOOM_IDLE_MS",
      "PI_RUNE_IDLE_MS",
      DEFAULT_IDLE_MS,
      MAX_TIMER_MS,
      `an integer between 1 and ${MAX_TIMER_MS} (milliseconds)`,
    );
    if (!Number.isSafeInteger(this.maxProcesses) || this.maxProcesses < 1) throw new RangeError("Pi pool maxProcesses must be a positive integer");
    if (!Number.isInteger(this.idleMs) || this.idleMs < 1 || this.idleMs > MAX_TIMER_MS) throw new RangeError("Pi pool idleMs must be a valid positive timer delay");
    this.sessions = new PiSessionIndex(options);
  }

  /**
   * Acquire the ready Pi for this ID; cwd is the session's project directory. When every slot is
   * busy it waits in line for one; `signal` or closing the pool ends the wait with an error.
   */
  async acquire(sessionId: string, cwd: string, signal?: AbortSignal): Promise<PiRpc> {
    return (await this.#waitForSession(sessionId, cwd, "unleased", signal)).rpc;
  }

  /** Check out Pi across multiple RPCs or asynchronous work; always release in a finally block. */
  async checkout(sessionId: string, cwd: string, signal?: AbortSignal): Promise<{ rpc: PiRpc; release: () => void }> {
    const entry = await this.#waitForSession(sessionId, cwd, "leased", signal);
    return {
      rpc: entry.rpc,
      release: () => {
        entry.leases--;
        this.#settle(sessionId, entry);
      },
    };
  }

  /** Close idle workers now and drain busy workers without handing them to new callers. */
  retireWorkers(directory?: string, sessionId?: string): Promise<void> {
    const cwd = directory === undefined ? undefined : resolve(directory);
    return this.#serialize(async () => {
      for (const [id, entry] of this.#live) {
        if ((cwd !== undefined && entry.cwd !== cwd) || (sessionId !== undefined && id !== sessionId)) continue;
        entry.state = "retiring";
        if (!entry.leases && !entry.rpc.busy) await this.#retire(id, entry);
      }
    });
  }

  /** Close a session worker before moving its transcript, without interrupting checked-out work. */
  retireIdleSession(sessionId: string): Promise<boolean> {
    return this.#serialize(async () => {
      const entry = this.#live.get(sessionId);
      if (!entry) return true;
      if (entry.leases || entry.rpc.busy) return false;
      await this.#retire(sessionId, entry);
      return true;
    });
  }

  async #waitForSession(sessionId: string, cwd: string, mode: "leased" | "unleased", signal?: AbortSignal): Promise<LiveSession> {
    const waiter: Waiter = { wake: () => {} };
    try {
      while (true) {
        signal?.throwIfAborted();
        const woken = new Promise<void>((wake) => { waiter.wake = wake; });
        const entry = await this.#serialize(async () => {
          signal?.throwIfAborted();
          const acquired = await this.#acquire(sessionId, resolve(cwd), waiter);
          if (acquired && mode === "leased") acquired.leases++;
          return acquired;
        });
        if (entry) return entry;
        await (signal ? Promise.race([woken, aborted(signal)]) : woken);
      }
    } finally {
      const at = this.#waiting.indexOf(waiter);
      if (at >= 0) this.#waiting.splice(at, 1);
      if (at === 0) this.#wakeNext();
    }
  }

  /** Stop granting acquisitions and close all live children, including busy sessions. */
  close(): Promise<void> {
    const closed = this.#closed ??= this.#serialize(async () => {
      await Promise.all([...this.#live].map(([id, entry]) => this.#retire(id, entry)));
    });
    for (const waiter of this.#waiting) waiter.wake();
    return closed;
  }

  /** The ready Pi, or `undefined` when the waiter must wait for a slot. */
  async #acquire(sessionId: string, cwd: string, waiter: Waiter): Promise<LiveSession | undefined> {
    if (this.#closed) throw new PiPoolClosedError();
    const existing = this.#live.get(sessionId);
    if (existing?.rpc.acceptingRequests && existing.state === "reusable" && existing.cwd === cwd) {
      this.#armIdleTimer(sessionId, existing);
      return existing;
    }
    // Queue first, so a slot freed while this looks for room wakes it instead of nobody.
    if (!this.#waiting.includes(waiter)) this.#waiting.push(waiter);
    if (existing) {
      if (existing.rpc.acceptingRequests && (existing.leases || existing.rpc.busy)) {
        existing.state = "retiring";
        return undefined;
      }
      await this.#retire(sessionId, existing);
    }
    const path = await this.sessions.find(sessionId, cwd);
    if (this.#waiting[0] !== waiter || !await this.#makeRoom()) return undefined;

    const extra = this.options.spawnOptions?.(sessionId, cwd);
    const env = extra?.env ? { ...(this.options.env ?? process.env), ...extra.env } : this.options.env;
    const rpc: PiRpc = PiRpc.spawn({
      ...this.options, cwd, env,
      args: [
        ...(this.options.args ?? []),
        ...(extra?.args ?? []),
        ...(this.options.sessionDir ? ["--session-dir", this.options.sessionDir] : []),
        ...(path ? ["--session", path] : ["--session-id", sessionId]),
      ],
      onEvent: (event) => this.options.onEvent?.(sessionId, event, rpc),
    });
    const entry: LiveSession = { rpc, cwd, state: "reusable", leases: 0, lastUsed: performance.now() };
    this.#live.set(sessionId, entry);
    void rpc.exited.then(() => this.#remove(sessionId, entry));
    rpc.onIdle(() => this.#settle(sessionId, entry));
    await rpc.ready;
    return entry;
  }

  /**
   * Free a slot if one is idle; false when every slot is busy. A slot acquired or settled within
   * EVICTION_GRACE_MS is kept: its caller may not have sent its first command yet.
   */
  async #makeRoom(): Promise<boolean> {
    if (this.#live.size < this.maxProcesses) return true;
    const now = performance.now();
    let candidate: [string, LiveSession] | undefined;
    let graceEnds = Infinity;
    for (const [id, entry] of this.#live) {
      if (!entry.rpc.acceptingRequests) {
        await this.#retire(id, entry);
        return true;
      }
      if (entry.leases || entry.rpc.busy) continue;
      if (entry.state === "retiring") {
        await this.#retire(id, entry);
        return true;
      }
      if (now - entry.lastUsed < EVICTION_GRACE_MS) graceEnds = Math.min(graceEnds, entry.lastUsed + EVICTION_GRACE_MS);
      else if (!candidate || entry.lastUsed < candidate[1].lastUsed) candidate = [id, entry];
    }
    if (candidate) {
      await this.#retire(...candidate);
      return true;
    }
    if (graceEnds !== Infinity) setTimeout(() => this.#wakeNext(), graceEnds - now).unref();
    return false;
  }

  #wakeNext(): void {
    this.#waiting[0]?.wake();
  }

  #settle(id: string, entry: LiveSession): void {
    if (entry.leases || entry.rpc.busy || this.#live.get(id) !== entry) return;
    if (entry.state === "retiring") {
      void this.#serialize(async () => {
        if (this.#live.get(id) === entry) await this.#retire(id, entry);
      });
    } else {
      this.#armIdleTimer(id, entry);
      this.#wakeNext();
    }
  }

  #armIdleTimer(id: string, entry: LiveSession): void {
    clearTimeout(entry.timer);
    entry.lastUsed = performance.now();
    entry.timer = setTimeout(() => {
      const timer = entry.timer;
      void this.#serialize(async () => {
        if (this.#live.get(id) === entry && entry.timer === timer && !entry.leases && !entry.rpc.busy) await this.#retire(id, entry);
      });
    }, this.idleMs);
    entry.timer.unref();
  }

  async #retire(id: string, entry: LiveSession): Promise<void> {
    this.#remove(id, entry);
    await entry.rpc.close();
  }

  #remove(id: string, entry: LiveSession): void {
    clearTimeout(entry.timer);
    if (this.#live.get(id) === entry) this.#live.delete(id);
    this.#wakeNext();
  }

  #serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(operation);
    this.#tail = result.catch(() => {});
    return result;
  }
}

function aborted(signal: AbortSignal): Promise<never> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
}

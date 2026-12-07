import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PiPoolClosedError, PiProcessPool } from "./index";

function isolatedPoolOptions(cwd: string) {
  return {
    env: { ...process.env, PI_CODING_AGENT_DIR: join(cwd, "agent") },
    sessionDir: cwd,
    maxProcesses: 1,
    args: ["--offline", "--no-extensions"],
  };
}

test("real Pi pool reuses concurrent acquisitions, evicts for capacity, and resumes persisted history", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "daisy-bloom-pool-"));
  const pool = new PiProcessPool(isolatedPoolOptions(cwd));
  try {
    const path = join(cwd, "session.jsonl");
    const timestamp = "2026-03-01T10:00:00Z";
    await writeFile(path, [
      { type: "session", version: 3, id: "ses_resume", cwd, timestamp },
      { type: "message", id: "00112233", parentId: null, timestamp, message: { role: "user", content: "previous turn", timestamp: Date.parse(timestamp) } },
    ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    const [session, sameSession] = await Promise.all([pool.acquire("ses_resume", cwd), pool.acquire("ses_resume", cwd)]);
    expect(sameSession).toBe(session);
    expect(await session.ready).toMatchObject({ sessionId: "ses_resume", sessionFile: path });
    await session.request({ type: "set_session_name", name: "renamed before eviction" });
    const other = await pool.acquire("ses_other", cwd);
    expect(await session.exited).toBeUndefined();
    expect((await other.ready).sessionId).toBe("ses_other");
    const resumed = await pool.acquire("ses_resume", cwd);
    expect(await resumed.ready).toMatchObject({ sessionId: "ses_resume", sessionFile: path, sessionName: "renamed before eviction" });
    expect((await resumed.request({ type: "get_messages" })).data.messages).toContainEqual(expect.objectContaining({ role: "user", content: "previous turn" }));
  } finally {
    await pool.close();
    await rm(cwd, { recursive: true, force: true });
  }
}, 20_000);

test("real Pi pool protects an active run through agent_settled, then closes it on idle timeout", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "daisy-bloom-pool-"));
  const extension = join(cwd, "run.ts");
  await writeFile(extension, `export default (pi) => {
    pi.registerProvider("pool-fixture", {
      api: "openai-completions", baseUrl: "http://127.0.0.1:1", apiKey: "fixture",
      models: [{ id: "fixture", name: "Fixture", reasoning: false, input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 }],
    });
    pi.on("agent_start", (_, ctx) => { ctx.abort(); });
    pi.on("agent_settled", async (_, ctx) => { await ctx.ui.confirm("settle run", "release"); });
  };`);
  const pool = new PiProcessPool({
    ...isolatedPoolOptions(cwd), idleMs: 100,
    args: ["--offline", "--no-extensions", "-e", extension, "--provider", "pool-fixture", "--model", "fixture"],
  });
  try {
    const session = await pool.acquire("ses_busy", cwd);
    const settleGate = Promise.withResolvers<string>();
    const seen: string[] = [];
    session.onEvent((event) => {
      seen.push(event.type);
      if (event.type === "extension_ui_request" && event.method === "confirm") settleGate.resolve(event.id);
    });
    expect((await session.request({ type: "prompt", message: "abort before any provider call" })).data.disposition).toBe("started");
    const id = await settleGate.promise;
    expect(seen).toContain("agent_start");
    expect(seen).toContain("agent_end");
    await Bun.sleep(200);
    // Every slot is busy: acquisitions wait in line instead of failing, and an aborted one leaves the line.
    let waited = false;
    const other = pool.acquire("ses_other", cwd).finally(() => { waited = true; });
    const cancel = new AbortController();
    const cancelled = pool.acquire("ses_cancelled", cwd, cancel.signal);
    await Bun.sleep(300);
    expect(waited).toBe(false);
    cancel.abort();
    await expect(cancelled).rejects.toThrow();
    await session.sendExtensionUIResponse({ type: "extension_ui_response", id, confirmed: true });
    expect(await session.exited).toBeUndefined();
    expect(seen).toContain("agent_settled");
    const otherSession = await other;
    expect((await otherSession.ready).sessionId).toBe("ses_other");

    // Closing the pool ends a wait with PiPoolClosedError.
    const otherSettle = Promise.withResolvers<void>();
    otherSession.onEvent((event) => { if (event.type === "extension_ui_request") otherSettle.resolve(); });
    await otherSession.request({ type: "prompt", message: "abort before any provider call" });
    await otherSettle.promise;
    const closing = pool.acquire("ses_closing", cwd);
    await Bun.sleep(100);
    await pool.close();
    await expect(closing).rejects.toBeInstanceOf(PiPoolClosedError);
  } finally {
    await pool.close();
    await rm(cwd, { recursive: true, force: true });
  }
}, 20_000);

test("PiProcessPool reads DAISY_BLOOM_MAX_PROCESSES and DAISY_BLOOM_IDLE_MS with strict validation and option overrides", () => {
  const defaults = new PiProcessPool({ env: {} });
  expect(defaults.maxProcesses).toBe(4);
  expect(defaults.idleMs).toBe(5 * 60_000);

  const fromEnv = new PiProcessPool({ env: { DAISY_BLOOM_MAX_PROCESSES: " 2 ", DAISY_BLOOM_IDLE_MS: " 2147483647 " } });
  expect(fromEnv.maxProcesses).toBe(2);
  expect(fromEnv.idleMs).toBe(2_147_483_647);

  const overridden = new PiProcessPool({
    maxProcesses: 6,
    idleMs: 1234,
    env: { DAISY_BLOOM_MAX_PROCESSES: "invalid", DAISY_BLOOM_IDLE_MS: "invalid" },
  });
  expect(overridden.maxProcesses).toBe(6);
  expect(overridden.idleMs).toBe(1234);

  for (const bad of ["", "   ", "0", "-1", "1.5", "2e1", "abc", "9007199254740992"]) {
    expect(() => new PiProcessPool({ env: { DAISY_BLOOM_MAX_PROCESSES: bad } })).toThrow(/Invalid DAISY_BLOOM_MAX_PROCESSES=/);
  }
  for (const bad of ["", "   ", "0", "-5", "1.5", "500ms", "abc", "2147483648"]) {
    expect(() => new PiProcessPool({ env: { DAISY_BLOOM_IDLE_MS: bad } })).toThrow(/Invalid DAISY_BLOOM_IDLE_MS=/);
  }
});

test("bridge startup fails immediately with a clear error when pool env vars are invalid", async () => {
  const bridgeRoot = join(import.meta.dir, "..", "..");
  for (const [name, value] of [["DAISY_BLOOM_MAX_PROCESSES", "0"], ["DAISY_BLOOM_IDLE_MS", "not-a-number"]] as const) {
    const proc = Bun.spawn([process.execPath, "run", "src/index.ts", "serve", "--port", "0"], {
      cwd: bridgeRoot,
      env: { ...process.env, [name]: value },
      stdout: "ignore",
      stderr: "pipe",
    });
    const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    expect(code).not.toBe(0);
    expect(stderr).toContain(`Invalid ${name}=`);
  }
}, 15_000);

test("real Pi pool evicts LRU idle slot at DAISY_BLOOM_MAX_PROCESSES and expires idle slots at DAISY_BLOOM_IDLE_MS", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "daisy-bloom-pool-"));
  const pool = new PiProcessPool({
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: join(cwd, "agent"),
      DAISY_BLOOM_MAX_PROCESSES: "2",
      DAISY_BLOOM_IDLE_MS: "60000",
    },
    sessionDir: cwd,
    args: ["--offline", "--no-extensions"],
  });
  try {
    expect(pool.maxProcesses).toBe(2);
    expect(pool.idleMs).toBe(60_000);
    const first = await pool.acquire("ses_first", cwd);
    const second = await pool.acquire("ses_second", cwd);
    // Touch first so second becomes least-recently-used.
    expect(await pool.acquire("ses_first", cwd)).toBe(first);
    const third = await pool.acquire("ses_third", cwd);
    expect(await second.exited).toBeUndefined();
    expect(first.acceptingRequests).toBe(true);
    expect(third.acceptingRequests).toBe(true);
  } finally {
    await pool.close();
  }

  const idlePool = new PiProcessPool({
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: join(cwd, "agent"),
      DAISY_BLOOM_MAX_PROCESSES: "2",
      DAISY_BLOOM_IDLE_MS: "150",
    },
    sessionDir: cwd,
    args: ["--offline", "--no-extensions"],
  });
  try {
    const idle = await idlePool.acquire("ses_idle_env", cwd);
    expect(await idle.exited).toBeUndefined();
  } finally {
    await idlePool.close();
    await rm(cwd, { recursive: true, force: true });
  }
}, 25_000);

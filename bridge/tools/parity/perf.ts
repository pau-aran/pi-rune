// Benchmarks daisy-bloom bridge overhead against Pi directly:
// 1. Time to first token (TTFT): interleaved A/B (direct Pi RPC vs bridge HTTP+SSE, 5 runs/side)
// 2. Cold Pi startup latency: PATH `pi` vs resolved binary vs `--no-extensions` (5 runs/side, zero LLM calls)
// 3. Memory per pooled Pi process: per-slot `pi` + extension subtree RSS/PSS via /proc for 1..8 slots (default & bare)
// 4. SSE latency: Pi stdout event -> SSE frame on /api/event (5 runs x 100 paced events + 1 unpaced burst)
//
// Usage: bun tools/parity/perf.ts [--port 4314] [--root /tmp/daisy-bloom-parity/perf] [--runs 5] [--skip-llm] [--only-memory]
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { cpus, loadavg, platform, release } from "node:os";
import { join, resolve } from "node:path";
import { PiProcessPool, PiRpc } from "../../src/pi/index";
import { startBridgeServer } from "../../src/server";

const FAKE_PI_BIN = resolve(import.meta.dir, "fake-pi-rpc.js");
const SHORT_PROMPT = "Reply with the single word OK.";

function argValue(flag: string, fallback: string): string {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1]! : fallback;
}

function stats(values: number[]) {
  if (values.length === 0) return { count: 0, median: NaN, p95: NaN, p99: NaN, min: NaN, max: NaN };
  const s = [...values].sort((a, b) => a - b);
  const pct = (p: number) => {
    const idx = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
    return s[idx]!;
  };
  const mid = s.length % 2 === 1 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2;
  return {
    count: s.length,
    median: round2(mid),
    p95: round2(pct(95)),
    p99: round2(pct(99)),
    min: round2(s[0]!),
    max: round2(s[s.length - 1]!),
  };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function tryCommand(cmd: string, args: string[]): string | undefined {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
  } catch {
    return undefined;
  }
}

type ProcMem = { pid: number; comm: string; rssKb: number; pssKb: number; swapKb: number; privateDirtyKb: number };

function readProcMem(pid: number): ProcMem | undefined {
  if (platform() !== "linux") return undefined;
  try {
    const comm = readFileSync(`/proc/${pid}/comm`, "utf8").trim();
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const rssMatch = status.match(/^VmRSS:\s+(\d+)\s+kB/m);
    const swapMatch = status.match(/^VmSwap:\s+(\d+)\s+kB/m);
    const rssKb = rssMatch ? Number(rssMatch[1]) : 0;
    const swapKb = swapMatch ? Number(swapMatch[1]) : 0;
    let pssKb = rssKb;
    let privateDirtyKb = 0;
    try {
      const smaps = readFileSync(`/proc/${pid}/smaps_rollup`, "utf8");
      const pssMatch = smaps.match(/^Pss:\s+(\d+)\s+kB/m);
      const privMatch = smaps.match(/^Private_Dirty:\s+(\d+)\s+kB/m);
      if (pssMatch) pssKb = Number(pssMatch[1]);
      if (privMatch) privateDirtyKb = Number(privMatch[1]);
    } catch {
      // smaps_rollup may be unreadable on some kernels; fall back to VmRSS.
    }
    return { pid, comm, rssKb, pssKb, swapKb, privateDirtyKb };
  } catch {
    return undefined;
  }
}

function directChildPids(pid: number): number[] {
  if (platform() !== "linux") return [];
  const out = new Set<number>();
  let tasks: string[] = [];
  try {
    tasks = readdirSync(`/proc/${pid}/task`);
  } catch {
    return [];
  }
  for (const tid of tasks) {
    let text = "";
    try {
      text = readFileSync(`/proc/${pid}/task/${tid}/children`, "utf8").trim();
    } catch {
      continue;
    }
    if (!text) continue;
    for (const raw of text.split(/\s+/)) {
      const child = Number(raw);
      if (Number.isInteger(child)) out.add(child);
    }
  }
  return [...out];
}

function descendantPids(rootPid: number): number[] {
  const out: number[] = [];
  const queue = [rootPid];
  const seen = new Set<number>([rootPid]);
  while (queue.length > 0) {
    const pid = queue.shift()!;
    for (const child of directChildPids(pid)) {
      if (!seen.has(child)) {
        seen.add(child);
        out.push(child);
        queue.push(child);
      }
    }
  }
  return out;
}

type SlotMem = {
  piPid: number;
  piRssMb: number;
  piPssMb: number;
  subtreeProcessCount: number;
  subtreeRssMb: number;
  subtreePssMb: number;
  subtreeSwapMb: number;
};

function readSlotMemories(rootPid: number): SlotMem[] {
  const slots: SlotMem[] = [];
  for (const childPid of directChildPids(rootPid)) {
    const piMem = readProcMem(childPid);
    if (!piMem || piMem.rssKb === 0) continue;
    const subPids = descendantPids(childPid);
    const subMems = subPids.map(readProcMem).filter((m): m is ProcMem => m !== undefined && m.rssKb > 0);
    const all = [piMem, ...subMems];
    slots.push({
      piPid: childPid,
      piRssMb: round2(piMem.rssKb / 1024),
      piPssMb: round2(piMem.pssKb / 1024),
      subtreeProcessCount: all.length,
      subtreeRssMb: round2(all.reduce((s, m) => s + m.rssKb, 0) / 1024),
      subtreePssMb: round2(all.reduce((s, m) => s + m.pssKb, 0) / 1024),
      subtreeSwapMb: round2(all.reduce((s, m) => s + m.swapKb, 0) / 1024),
    });
  }
  return slots;
}

async function openSse(origin: string) {
  const controller = new AbortController();
  const res = await fetch(`${origin}/api/event`, {
    headers: { accept: "text/event-stream" },
    signal: controller.signal,
  });
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const listeners = new Set<(ev: Record<string, unknown>, recvWallMs: number, recvPerfMs: number) => void>();

  const pump = (async () => {
    let buf = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const recvWallMs = performance.timeOrigin + performance.now();
        const recvPerfMs = performance.now();
        buf += decoder.decode(value, { stream: true });
        for (let idx = buf.indexOf("\n\n"); idx >= 0; idx = buf.indexOf("\n\n")) {
          const chunk = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          for (const line of chunk.split("\n")) {
            if (!line.startsWith("data: ")) continue;
            const ev = JSON.parse(line.slice(6)) as Record<string, unknown>;
            for (const fn of listeners) fn(ev, recvWallMs, recvPerfMs);
          }
        }
      }
    } catch {
      // Closed by AbortController.
    }
  })();

  function onEvent(fn: (ev: Record<string, unknown>, recvWallMs: number, recvPerfMs: number) => void) {
    listeners.add(fn);
    return () => { listeners.delete(fn); };
  }

  async function close() {
    controller.abort();
    await reader.cancel().catch(() => {});
    await pump;
  }

  return { onEvent, close };
}

async function measureColdStartup(workDir: string, runs: number, pathBin: string, directBin?: string) {
  const pathSamples: number[] = [];
  const directSamples: number[] = [];
  const bareSamples: number[] = [];
  let errors = 0;

  async function one(bin: string, extraArgs: string[] = []): Promise<number> {
    const t0 = performance.now();
    const rpc = PiRpc.spawn({ cwd: workDir, bin, args: ["--no-session", ...extraArgs] });
    try {
      const state = await rpc.ready;
      const elapsed = performance.now() - t0;
      if (!state.sessionId) errors += 1;
      return elapsed;
    } finally {
      await rpc.close();
    }
  }

  // 1 untimed warmup so OS page cache is warm across all configurations.
  await one(directBin ?? pathBin, ["--no-extensions"]);

  for (let i = 0; i < runs; i++) {
    pathSamples.push(await one(pathBin));
    if (directBin && directBin !== pathBin) {
      directSamples.push(await one(directBin));
    }
    bareSamples.push(await one(directBin ?? pathBin, ["--no-extensions"]));
  }

  return {
    runs,
    errors,
    pathWithExtensions: { samplesMs: pathSamples.map(round2), ...stats(pathSamples) },
    ...(directSamples.length > 0
      ? { directWithExtensions: { samplesMs: directSamples.map(round2), ...stats(directSamples) } }
      : {}),
    bareNoExtensions: { samplesMs: bareSamples.map(round2), ...stats(bareSamples) },
  };
}

async function measureTtftInterleaved(workDir: string, sessionDir: string, port: number, runs: number) {
  const directTtftMs: number[] = [];
  const bridgeTtftMs: number[] = [];
  const bridgeStepFirstTokenMs: number[] = [];
  let directErrors = 0;
  let bridgeErrors = 0;
  let activeModel = { id: "", providerID: "", variant: undefined as string | undefined };
  let postTurnSlotMem: SlotMem | undefined;

  const prevSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR;
  process.env.PI_CODING_AGENT_SESSION_DIR = sessionDir;

  const server = startBridgeServer({ hostname: "127.0.0.1", port, version: "local" });
  const origin = server.url.origin;
  const sse = await openSse(origin);

  try {
    const agentRes = await fetch(`${origin}/api/agent?${new URLSearchParams({ "location[directory]": workDir })}`);
    const agentJson = await agentRes.json() as { data: Array<{ model?: { id: string; providerID: string; variant?: string } }> };
    const m = agentJson.data[0]?.model;
    if (!m) throw new Error("Bridge returned no active model on /api/agent");
    activeModel = { id: m.id, providerID: m.providerID, variant: m.variant };

    async function runDirectOne(idx: number) {
      const rpc = PiRpc.spawn({
        cwd: workDir,
        args: ["--session-dir", join(sessionDir, "direct"), "--session-id", `ses_perf_direct_${idx}_${Date.now()}`],
      });
      try {
        await rpc.ready;
        let firstTokenMs: number | undefined;
        let contentLen = 0;
        let settleResolve!: () => void;
        const settled = new Promise<void>((r) => { settleResolve = r; });

        const t0 = performance.now();
        const off = rpc.onEvent((ev) => {
          if (ev.type === "message_update") {
            const ame = ev.assistantMessageEvent;
            if ((ame.type === "text_delta" || ame.type === "thinking_delta") && ame.delta.length > 0) {
              if (firstTokenMs === undefined) firstTokenMs = performance.now() - t0;
              contentLen += ame.delta.length;
            }
          }
          if (ev.type === "agent_settled") settleResolve();
        });
        await rpc.request({ type: "prompt", message: SHORT_PROMPT });
        await settled;
        off();

        if (idx === 0) {
          postTurnSlotMem = readSlotMemories(process.pid)[0];
        }

        if (firstTokenMs === undefined || contentLen === 0) {
          directErrors += 1;
        } else {
          directTtftMs.push(firstTokenMs);
        }
      } finally {
        await rpc.close();
      }
    }

    async function runBridgeOne() {
      const createRes = await fetch(`${origin}/api/session`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ location: { directory: workDir } }),
      });
      const created = await createRes.json() as { data: { id: string } };
      const sessionId = created.data.id;

      // Pre-warm the session's pooled Pi process with the same active model so both sides start warm with zero history.
      const warmRes = await fetch(`${origin}/api/session/${sessionId}/model`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: activeModel }),
      });
      if (warmRes.status !== 204) throw new Error(`Model pre-warm failed: ${warmRes.status}`);

      let firstTokenMs: number | undefined;
      let stepFirstTokenMs: number | undefined;
      let contentLen = 0;
      let outcome = "";
      let settleResolve!: () => void;
      const settled = new Promise<void>((r) => { settleResolve = r; });

      const t0 = performance.now();
      const off = sse.onEvent((ev, _wall, recvPerfMs) => {
        const data = ev.data as Record<string, unknown> | undefined;
        if (!data || data.sessionID !== sessionId) return;
        if (ev.type === "session.step.first-token" && stepFirstTokenMs === undefined) {
          stepFirstTokenMs = recvPerfMs - t0;
        }
        if ((ev.type === "session.text.delta" || ev.type === "session.reasoning.delta") && typeof data.delta === "string" && data.delta.length > 0) {
          if (firstTokenMs === undefined) firstTokenMs = recvPerfMs - t0;
          contentLen += data.delta.length;
        }
        if (ev.type === "session.execution.succeeded" || ev.type === "session.execution.failed" || ev.type === "session.execution.interrupted") {
          outcome = String(ev.type);
          settleResolve();
        }
      });

      const promptRes = await fetch(`${origin}/api/session/${sessionId}/prompt`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: SHORT_PROMPT }),
      });
      if (!promptRes.ok) throw new Error(`POST /prompt failed: ${promptRes.status}`);
      await settled;
      off();

      if (outcome !== "session.execution.succeeded" || firstTokenMs === undefined || contentLen === 0) {
        bridgeErrors += 1;
      } else {
        bridgeTtftMs.push(firstTokenMs);
        if (stepFirstTokenMs !== undefined) bridgeStepFirstTokenMs.push(stepFirstTokenMs);
      }

      await fetch(`${origin}/api/session/${sessionId}`, { method: "DELETE" });
    }

    for (let i = 0; i < runs; i++) {
      console.error(`TTFT run ${i + 1}/${runs}: direct Pi...`);
      await runDirectOne(i);
      console.error(`TTFT run ${i + 1}/${runs}: bridge HTTP...`);
      await runBridgeOne();
    }
  } finally {
    await sse.close();
    await server.close();
    if (prevSessionDir === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
    else process.env.PI_CODING_AGENT_SESSION_DIR = prevSessionDir;
  }

  return {
    model: `${activeModel.providerID}/${activeModel.id}${activeModel.variant ? `:${activeModel.variant}` : ""}`,
    runsPerSide: runs,
    direct: { errors: directErrors, samplesMs: directTtftMs.map(round2), ...stats(directTtftMs) },
    bridge: {
      errors: bridgeErrors,
      samplesMs: bridgeTtftMs.map(round2),
      ...stats(bridgeTtftMs),
      stepFirstTokenSamplesMs: bridgeStepFirstTokenMs.map(round2),
    },
    postTurnSlotMem,
  };
}

async function measurePoolMemoryMode(workDir: string, sessionDir: string, extraArgs: string[]) {
  const baseline = readProcMem(process.pid);
  const pool = new PiProcessPool({ maxProcesses: 8, sessionDir, args: extraArgs });
  let closing = false;
  let unexpectedExits = 0;
  const snapshots: Array<{
    poolSize: number;
    bridgeRssMb: number;
    slotCount: number;
    totalProcesses: number;
    piProcessRssMb: ReturnType<typeof stats>;
    piProcessPssMb: ReturnType<typeof stats>;
    slotSubtreeRssMb: ReturnType<typeof stats>;
    slotSubtreePssMb: ReturnType<typeof stats>;
    totalPoolPssMb: number;
    totalPoolRssMb: number;
    totalPoolSwapMb: number;
  }> = [];

  try {
    const targets = [1, 2, 3, 4, 8];
    let current = 0;
    for (const target of targets) {
      while (current < target) {
        current += 1;
        const rpc = await pool.acquire(`ses_mem_${extraArgs.length}_${current}_${Date.now()}`, workDir);
        void rpc.exited.then(() => {
          if (!closing) unexpectedExits += 1;
        });
      }
      await Bun.sleep(250);
      const bridgeMem = readProcMem(process.pid);
      const slots = readSlotMemories(process.pid);
      snapshots.push({
        poolSize: target,
        bridgeRssMb: round2((bridgeMem?.rssKb ?? 0) / 1024),
        slotCount: slots.length,
        totalProcesses: slots.reduce((s, x) => s + x.subtreeProcessCount, 0),
        piProcessRssMb: stats(slots.map((x) => x.piRssMb)),
        piProcessPssMb: stats(slots.map((x) => x.piPssMb)),
        slotSubtreeRssMb: stats(slots.map((x) => x.subtreeRssMb)),
        slotSubtreePssMb: stats(slots.map((x) => x.subtreePssMb)),
        totalPoolPssMb: round2(slots.reduce((s, x) => s + x.subtreePssMb, 0)),
        totalPoolRssMb: round2(slots.reduce((s, x) => s + x.subtreeRssMb, 0)),
        totalPoolSwapMb: round2(slots.reduce((s, x) => s + x.subtreeSwapMb, 0)),
      });
    }
  } finally {
    closing = true;
    await pool.close();
    await Bun.sleep(200);
  }
  const leakedProcessesAfterClose = readSlotMemories(process.pid).reduce((s, x) => s + x.subtreeProcessCount, 0);

  return {
    baselineBridgeRssMb: round2((baseline?.rssKb ?? 0) / 1024),
    baselineBridgePssMb: round2((baseline?.pssKb ?? 0) / 1024),
    unexpectedExits,
    leakedProcessesAfterClose,
    snapshots,
  };
}

async function measureSseLatency(workDir: string, sessionDir: string, port: number, runs: number) {
  const prevBin = process.env.DAISY_BLOOM_PI_BIN;
  const prevDir = process.env.PI_CODING_AGENT_SESSION_DIR;
  process.env.DAISY_BLOOM_PI_BIN = FAKE_PI_BIN;
  process.env.PI_CODING_AGENT_SESSION_DIR = sessionDir;

  const server = startBridgeServer({ hostname: "127.0.0.1", port, version: "local" });
  const origin = server.url.origin;
  const sse = await openSse(origin);

  const runMediansMs: number[] = [];
  const allPacedLatenciesMs: number[] = [];
  let pacedErrors = 0;
  let burstLatenciesMs: number[] = [];
  let burstErrors = 0;

  try {
    const createRes = await fetch(`${origin}/api/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ location: { directory: workDir } }),
    });
    const sessionId = ((await createRes.json()) as { data: { id: string } }).data.id;

    async function runOne(count: number, intervalMs: number): Promise<{ latencies: number[]; errors: number }> {
      const latencies: number[] = [];
      let errors = 0;
      let expectedSeq = 0;
      let settleResolve!: () => void;
      const settled = new Promise<void>((r) => { settleResolve = r; });

      const off = sse.onEvent((ev, recvWallMs) => {
        const data = ev.data as Record<string, unknown> | undefined;
        if (!data || data.sessionID !== sessionId) return;
        if (ev.type === "session.text.delta" && typeof data.delta === "string") {
          const [seqRaw, tsRaw] = data.delta.trim().split(":");
          const seq = Number(seqRaw);
          const sentWallMs = Number(tsRaw);
          if (seq !== expectedSeq || !Number.isFinite(sentWallMs)) {
            errors += 1;
          } else {
            const deltaMs = recvWallMs - sentWallMs;
            if (deltaMs < 0) errors += 1;
            else latencies.push(deltaMs);
          }
          expectedSeq += 1;
        }
        if (ev.type === "session.execution.succeeded" || ev.type === "session.execution.failed") {
          settleResolve();
        }
      });

      const res = await fetch(`${origin}/api/session/${sessionId}/prompt`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: `burst:${count}:${intervalMs}` }),
      });
      if (!res.ok) throw new Error(`burst prompt failed: ${res.status}`);
      await settled;
      off();
      if (expectedSeq !== count) errors += Math.abs(count - expectedSeq);
      return { latencies, errors };
    }

    await runOne(20, 2);

    for (let i = 0; i < runs; i++) {
      const { latencies, errors } = await runOne(100, 2);
      pacedErrors += errors;
      allPacedLatenciesMs.push(...latencies);
      runMediansMs.push(stats(latencies).median);
    }

    const burst = await runOne(200, 0);
    burstLatenciesMs = burst.latencies;
    burstErrors = burst.errors;
  } finally {
    await sse.close();
    await server.close();
    if (prevBin === undefined) delete process.env.DAISY_BLOOM_PI_BIN;
    else process.env.DAISY_BLOOM_PI_BIN = prevBin;
    if (prevDir === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
    else process.env.PI_CODING_AGENT_SESSION_DIR = prevDir;
  }

  return {
    paced2ms: {
      runs,
      eventsPerRun: 100,
      errors: pacedErrors,
      perRunMediansMs: runMediansMs.map(round2),
      overall: stats(allPacedLatenciesMs),
    },
    unpaced0ms: {
      events: 200,
      errors: burstErrors,
      overall: stats(burstLatenciesMs),
    },
  };
}

async function main() {
  const port = Number(argValue("--port", "4314"));
  const root = argValue("--root", "/tmp/daisy-bloom-parity/perf");
  const runs = Number(argValue("--runs", "5"));
  const onlyMemory = process.argv.includes("--only-memory");
  const skipLlm = onlyMemory || process.argv.includes("--skip-llm");

  rmSync(root, { recursive: true, force: true });
  const workDir = join(root, "repo");
  const ttftSessions = join(root, "sessions-ttft");
  const memDefaultSessions = join(root, "sessions-mem-default");
  const memBareSessions = join(root, "sessions-mem-bare");
  const sseSessions = join(root, "sessions-sse");
  mkdirSync(workDir, { recursive: true });
  mkdirSync(ttftSessions, { recursive: true });
  mkdirSync(memDefaultSessions, { recursive: true });
  mkdirSync(memBareSessions, { recursive: true });
  mkdirSync(sseSessions, { recursive: true });

  const pathPi = tryCommand("which", ["pi"]) ?? "pi";
  const directPi = tryCommand("mise", ["which", "pi"]);
  const piVersion = tryCommand("pi", ["--version"])?.split("\n").pop();

  const envInfo = {
    os: `${platform()} ${release()}`,
    cpuCount: cpus().length,
    loadAvgBefore: loadavg().map(round2),
    bunVersion: Bun.version,
    nodeVersion: process.versions.node,
    piVersion,
  };

  let sseLatency: Awaited<ReturnType<typeof measureSseLatency>> | undefined;
  let coldStartup: Awaited<ReturnType<typeof measureColdStartup>> | undefined;
  if (!onlyMemory) {
    console.error("1/4 Measuring SSE latency (Pi stdout -> /api/event)...");
    sseLatency = await measureSseLatency(workDir, sseSessions, port, runs);

    console.error("2/4 Measuring cold Pi startup latency (PATH vs direct vs --no-extensions)...");
    coldStartup = await measureColdStartup(workDir, runs, pathPi, directPi);
  }

  console.error("3/4 Measuring memory per pooled Pi slot (1..8, bare --no-extensions and default with extensions)...");
  const poolMemoryBare = await measurePoolMemoryMode(workDir, memBareSessions, ["--no-extensions"]);
  const poolMemoryDefault = await measurePoolMemoryMode(workDir, memDefaultSessions, []);

  let ttft: Awaited<ReturnType<typeof measureTtftInterleaved>> | undefined;
  if (!skipLlm) {
    console.error("4/4 Measuring warm TTFT (interleaved direct Pi vs bridge HTTP)...");
    ttft = await measureTtftInterleaved(workDir, ttftSessions, port, runs);
  }

  const report = {
    env: { ...envInfo, loadAvgAfter: loadavg().map(round2) },
    ...(sseLatency ? { sseLatency } : {}),
    ...(coldStartup ? { coldStartup } : {}),
    poolMemory: { bareNoExtensions: poolMemoryBare, defaultWithExtensions: poolMemoryDefault },
    ...(ttft ? { ttft } : {}),
  };

  console.log(JSON.stringify(report, null, 2));
}

await main();

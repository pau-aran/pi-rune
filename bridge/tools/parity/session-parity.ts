// Runs the same tool-calling prompt once via standalone `pi -p` and once through the bridge HTTP API,
// then structurally compares the two resulting Pi session JSONL files.
// Usage: bun tools/parity/session-parity.ts [--port 4314] [--root /tmp/daisy-bloom-parity]
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startBridgeServer } from "../../src/server";

const PROMPT =
  'In this repo, call the read tool on calc.py and call the bash tool to run "wc -l calc.py". Then briefly state the function names and line count.';

function argValue(flag: string, fallback: string): string {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1]! : fallback;
}

function makeRepo(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(dir + "/calc.py", "def add(a, b):\n    return a + b\n\ndef sub(a, b):\n    return a - b\n");
  writeFileSync(dir + "/README.md", "# parity repo\n");
  const git = (args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git(["init", "-q"]);
  git(["add", "."]);
  git(["-c", "user.name=parity", "-c", "user.email=parity@example.com", "commit", "-qm", "init"]);
}

type SessionStructure = {
  file: string;
  sidecarFiles: string[];
  header: { type: string; version: unknown; idPrefix: string; hasCwd: boolean; hasTimestamp: boolean };
  entryTypes: string[];
  parentChainValid: boolean;
  messageRoles: string[];
  modelUsed: string | null;
  thinkingLevel: string | null;
  toolCalls: Array<{ name: string; args: Record<string, unknown> }>;
  toolResults: Array<{ toolName: string; isError: boolean; hasText: boolean }>;
  assistantBlockTypes: string[][];
};

function parseSessionStructure(sessionDir: string): SessionStructure {
  const files = readdirSync(sessionDir).sort();
  const jsonlFiles = files.filter((f) => f.endsWith(".jsonl"));
  if (jsonlFiles.length !== 1) {
    throw new Error(`Expected exactly 1 .jsonl file in ${sessionDir}, found ${jsonlFiles.length}: ${files.join(", ")}`);
  }
  const file = join(sessionDir, jsonlFiles[0]!);
  const sidecarFiles = files.filter((f) => !f.endsWith(".jsonl"));
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
  const header = lines[0]!;
  const entries = lines.slice(1);

  const ids = new Set<string>();
  let parentChainValid = true;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    if (typeof e.id !== "string") { parentChainValid = false; break; }
    if (i === 0) {
      if (e.parentId !== null) parentChainValid = false;
    } else if (typeof e.parentId !== "string" || !ids.has(e.parentId)) {
      parentChainValid = false;
    }
    ids.add(e.id);
  }

  const entryTypes = entries.map((e) => String(e.type));
  const messageRoles: string[] = [];
  const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const toolResults: Array<{ toolName: string; isError: boolean; hasText: boolean }> = [];
  const assistantBlockTypes: string[][] = [];
  let modelUsed: string | null = null;
  let thinkingLevel: string | null = null;

  for (const e of entries) {
    if (e.type === "model_change" && typeof e.provider === "string" && typeof e.modelId === "string") {
      modelUsed = `${e.provider}/${e.modelId}`;
    }
    if (e.type === "thinking_level_change" && typeof e.thinkingLevel === "string") {
      thinkingLevel = e.thinkingLevel;
    }
    if (e.type !== "message" || !e.message || typeof e.message !== "object") continue;
    const msg = e.message as Record<string, unknown>;
    messageRoles.push(String(msg.role));

    if (msg.role === "assistant") {
      if (typeof msg.provider === "string" && typeof msg.model === "string") {
        modelUsed = `${msg.provider}/${msg.model}`;
      }
      if (typeof msg.thinkingLevel === "string") {
        thinkingLevel = msg.thinkingLevel;
      }
      const content = Array.isArray(msg.content) ? msg.content as Record<string, unknown>[] : [];
      assistantBlockTypes.push(content.map((b) => String(b.type)));
      for (const b of content) {
        if (b.type === "toolCall") {
          toolCalls.push({
            name: String(b.name),
            args: (b.arguments && typeof b.arguments === "object" ? b.arguments : {}) as Record<string, unknown>,
          });
        }
      }
    } else if (msg.role === "toolResult") {
      const content = Array.isArray(msg.content) ? msg.content as Record<string, unknown>[] : [];
      const hasText = content.some((b) => b.type === "text" && typeof b.text === "string" && b.text.length > 0);
      toolResults.push({
        toolName: String(msg.toolName),
        isError: Boolean(msg.isError),
        hasText,
      });
    }
  }

  const rawId = typeof header.id === "string" ? header.id : "";
  const idPrefix = rawId.startsWith("ses_") ? "ses_" : /^[0-9a-f-]{36}$/i.test(rawId) ? "uuid" : rawId.slice(0, 8);

  return {
    file,
    sidecarFiles,
    header: {
      type: String(header.type),
      version: header.version,
      idPrefix,
      hasCwd: typeof header.cwd === "string" && header.cwd.length > 0,
      hasTimestamp: typeof header.timestamp === "string" && Number.isFinite(Date.parse(header.timestamp)),
    },
    entryTypes,
    parentChainValid,
    messageRoles,
    modelUsed,
    thinkingLevel,
    toolCalls,
    toolResults,
    assistantBlockTypes,
  };
}

async function runDirectPi(repoDir: string, sessionDir: string): Promise<{ durationMs: number; stdout: string }> {
  const piBin = (process.env.DAISY_BLOOM_PI_BIN ?? process.env.PI_RUNE_PI_BIN) || "pi";
  const t0 = performance.now();
  const proc = Bun.spawn([piBin, "-p", "--session-dir", sessionDir, PROMPT], {
    cwd: repoDir,
    env: { ...process.env, PI_CODING_AGENT_SESSION_DIR: sessionDir },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) {
    throw new Error(`pi -p exited with ${code}: ${stderr.trim() || stdout.trim()}`);
  }
  return { durationMs: performance.now() - t0, stdout: stdout.trim() };
}

async function runBridgeHttp(repoDir: string, sessionDir: string, port: number): Promise<{
  durationMs: number;
  sessionId: string;
  sseEventTypes: string[];
  projectedMessageTypes: string[];
  projectedTools: string[];
}> {
  const prev = process.env.PI_CODING_AGENT_SESSION_DIR;
  process.env.PI_CODING_AGENT_SESSION_DIR = sessionDir;
  const server = startBridgeServer({ hostname: "127.0.0.1", port, version: "local" });
  const origin = server.url.origin;
  const controller = new AbortController();

  try {
    const sseRes = await fetch(`${origin}/api/event`, {
      headers: { accept: "text/event-stream" },
      signal: controller.signal,
    });
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    const sseEventTypes: string[] = [];
    let settleResolve!: (ev: Record<string, unknown>) => void;
    let settleReject!: (err: Error) => void;
    const settled = new Promise<Record<string, unknown>>((res, rej) => {
      settleResolve = res;
      settleReject = rej;
    });
    const timer = setTimeout(() => settleReject(new Error("Timed out waiting for bridge execution to settle")), 120_000);

    const pump = (async () => {
      let buf = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          for (let idx = buf.indexOf("\n\n"); idx >= 0; idx = buf.indexOf("\n\n")) {
            const chunk = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            for (const line of chunk.split("\n")) {
              if (!line.startsWith("data: ")) continue;
              const ev = JSON.parse(line.slice(6)) as Record<string, unknown>;
              sseEventTypes.push(String(ev.type));
              if (ev.type === "session.execution.succeeded" || ev.type === "session.execution.failed" || ev.type === "session.execution.interrupted") {
                clearTimeout(timer);
                settleResolve(ev);
              }
            }
          }
        }
      } catch {
        // Stream aborted after settle.
      }
    })();

    const t0 = performance.now();
    const createRes = await fetch(`${origin}/api/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ location: { directory: repoDir } }),
    });
    if (!createRes.ok) throw new Error(`POST /api/session failed: ${createRes.status}`);
    const created = await createRes.json() as { data: { id: string } };
    const sessionId = created.data.id;

    const promptRes = await fetch(`${origin}/api/session/${sessionId}/prompt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: PROMPT }),
    });
    if (!promptRes.ok) throw new Error(`POST /api/session/${sessionId}/prompt failed: ${promptRes.status}`);

    const outcome = await settled;
    const durationMs = performance.now() - t0;
    if (outcome.type !== "session.execution.succeeded") {
      throw new Error(`Bridge execution did not succeed: ${JSON.stringify(outcome)}`);
    }

    const msgRes = await fetch(`${origin}/api/session/${sessionId}/message?limit=50&order=asc`);
    const msgJson = await msgRes.json() as { data: Array<Record<string, unknown>> };
    const projectedMessageTypes = msgJson.data.map((m) => String(m.type));
    const projectedTools: string[] = [];
    for (const m of msgJson.data) {
      if (m.type === "assistant" && Array.isArray(m.content)) {
        for (const c of m.content as Array<Record<string, unknown>>) {
          if (c.type === "tool") projectedTools.push(String(c.name));
        }
      }
    }

    controller.abort();
    await reader.cancel().catch(() => {});
    await pump;
    return { durationMs, sessionId, sseEventTypes, projectedMessageTypes, projectedTools };
  } finally {
    await server.close();
    if (prev === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
    else process.env.PI_CODING_AGENT_SESSION_DIR = prev;
  }
}

async function main() {
  const port = Number(argValue("--port", "4314"));
  const root = argValue("--root", "/tmp/daisy-bloom-parity");
  const directRepo = join(root, "repo-direct");
  const bridgeRepo = join(root, "repo-bridge");
  const directSessionDir = join(root, "pi-sessions-direct");
  const bridgeSessionDir = join(root, "pi-sessions");

  rmSync(directSessionDir, { recursive: true, force: true });
  rmSync(bridgeSessionDir, { recursive: true, force: true });
  mkdirSync(directSessionDir, { recursive: true });
  mkdirSync(bridgeSessionDir, { recursive: true });
  makeRepo(directRepo);
  makeRepo(bridgeRepo);

  console.error("Running standalone pi -p...");
  const directRun = await runDirectPi(directRepo, directSessionDir);
  console.error(`Direct pi finished in ${directRun.durationMs.toFixed(0)} ms`);

  console.error(`Running bridge HTTP on port ${port}...`);
  const bridgeRun = await runBridgeHttp(bridgeRepo, bridgeSessionDir, port);
  console.error(`Bridge HTTP finished in ${bridgeRun.durationMs.toFixed(0)} ms`);

  const direct = parseSessionStructure(directSessionDir);
  const bridge = parseSessionStructure(bridgeSessionDir);

  const report = {
    prompt: PROMPT,
    directDurationMs: Math.round(directRun.durationMs),
    bridgeDurationMs: Math.round(bridgeRun.durationMs),
    direct,
    bridge,
    bridgeProjection: {
      sessionId: bridgeRun.sessionId,
      sseEventCount: bridgeRun.sseEventTypes.length,
      projectedMessageTypes: bridgeRun.projectedMessageTypes,
      projectedTools: bridgeRun.projectedTools,
    },
    comparison: {
      sameHeaderTypeAndVersion: direct.header.type === bridge.header.type && direct.header.version === bridge.header.version,
      idPrefixes: { direct: direct.header.idPrefix, bridge: bridge.header.idPrefix },
      sameEntryTypes: JSON.stringify(direct.entryTypes) === JSON.stringify(bridge.entryTypes),
      sameMessageRoles: JSON.stringify(direct.messageRoles) === JSON.stringify(bridge.messageRoles),
      sameToolNames: JSON.stringify(direct.toolCalls.map((t) => t.name)) === JSON.stringify(bridge.toolCalls.map((t) => t.name)),
      sameToolArgs: JSON.stringify(direct.toolCalls) === JSON.stringify(bridge.toolCalls),
      bothParentChainsValid: direct.parentChainValid && bridge.parentChainValid,
      bothAllToolResultsOk:
        direct.toolResults.every((r) => !r.isError && r.hasText) &&
        bridge.toolResults.every((r) => !r.isError && r.hasText),
    },
  };

  console.log(JSON.stringify(report, null, 2));
}

await main();

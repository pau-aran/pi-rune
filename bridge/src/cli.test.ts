import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { discoverBridge, runConnectionsCli, runSessionCli } from "./cli";
import { registerBridgeService } from "./service-registration";
import { startBridgeServer } from "./server";

const FAKE_PI = resolve(import.meta.dir, "..", "tools", "parity", "fake-pi-rpc.js");

async function withFakePi<T>(fn: (dirs: { root: string; repoA: string; repoB: string; stateDir: string }) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "daisy-bloom-cli-test-"));
  const repoA = join(root, "repo-a");
  const repoB = join(root, "repo-b");
  const stateDir = join(root, "state");
  const sessionDir = join(root, "pi-sessions");
  await Promise.all([
    mkdir(repoA, { recursive: true }),
    mkdir(repoB, { recursive: true }),
    mkdir(stateDir, { recursive: true }),
    mkdir(sessionDir, { recursive: true }),
  ]);

  const saved = {
    DAISY_BLOOM_PI_BIN: process.env.DAISY_BLOOM_PI_BIN,
    PI_CODING_AGENT_SESSION_DIR: process.env.PI_CODING_AGENT_SESSION_DIR,
  };
  process.env.DAISY_BLOOM_PI_BIN = FAKE_PI;
  process.env.PI_CODING_AGENT_SESSION_DIR = sessionDir;

  try {
    return await fn({ root, repoA, repoB, stateDir });
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
}

async function execCli(
  args: string[],
  options: { env?: NodeJS.ProcessEnv; cwd?: string; stdin?: string } = {},
) {
  let stdout = "";
  let stderr = "";
  const code = await runSessionCli(args, {
    env: options.env ?? {},
    cwd: options.cwd ?? process.cwd(),
    stdout: text => { stdout += text; },
    stderr: text => { stderr += text; },
    readStdin: async () => options.stdin ?? "",
  });
  return {
    code,
    stdout,
    stderr,
    json: stdout.trim() ? JSON.parse(stdout) : undefined,
    errorJson: stderr.trim() ? JSON.parse(stderr) : undefined,
  };
}

describe("daisy-bloom session CLI", () => {
  test("discovers authenticated service.json ahead of DAISY_BLOOM_URL and respects channel", async () => {
    const root = await mkdtemp(join(tmpdir(), "daisy-bloom-discover-"));
    try {
      const state = join(root, "state");
      const serviceFile = join(state, "opencode", "service.json");
      const localFile = join(state, "opencode", "service-local.json");
      await registerBridgeService(serviceFile, {
        id: "srv1",
        version: "test",
        url: "http://127.0.0.1:4341/",
        pid: process.pid,
        password: "secret-password",
      });
      await registerBridgeService(localFile, {
        id: "srv2",
        version: "test",
        url: "http://127.0.0.1:4342",
        pid: process.pid,
        password: "local-password",
      });

      const fromServiceEnv = discoverBridge({}, {
        DAISY_BLOOM_SERVICE_FILE: serviceFile,
        DAISY_BLOOM_URL: "http://127.0.0.1:9999",
      });
      expect(fromServiceEnv.url).toBe("http://127.0.0.1:4341");
      expect(fromServiceEnv.authHeader).toBe(`Basic ${Buffer.from("opencode:secret-password").toString("base64")}`);

      const fromDefault = discoverBridge({}, { XDG_STATE_HOME: state });
      expect(fromDefault.url).toBe("http://127.0.0.1:4341");

      const fromLocalChannel = discoverBridge({}, {
        XDG_STATE_HOME: state,
        OPENCODE_DESKTOP_SERVER_CHANNEL: "local",
      });
      expect(fromLocalChannel.url).toBe("http://127.0.0.1:4342");

      const fromUrlFlag = discoverBridge({ url: "http://127.0.0.1:4399/" }, {
        DAISY_BLOOM_SERVICE_FILE: serviceFile,
      });
      expect(fromUrlFlag).toEqual({ url: "http://127.0.0.1:4399" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("runs new, list, get, prompt, wait, read, open, stop and exit codes end-to-end", async () => {
    await withFakePi(async ({ root, repoA, repoB, stateDir }) => {
      const password = "cli-test-password";
      const serviceFile = join(root, "opencode", "service.json");
      const server = startBridgeServer({
        hostname: "127.0.0.1",
        port: 0,
        version: "test",
        password,
        stateDirectory: stateDir,
      });
      const reg = await registerBridgeService(serviceFile, {
        id: "cli1",
        version: "test",
        url: server.url.origin,
        pid: process.pid,
        password,
      });
      expect(reg.type).toBe("registered");
      server.setServiceFile(serviceFile);

      const authHeader = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
      const streamController = new AbortController();
      const events: { type: string; data: unknown }[] = [];
      const sseRes = await fetch(`${server.url.origin}/api/event`, {
        headers: { authorization: authHeader },
        signal: streamController.signal,
      });
      const reader = sseRes.body!.getReader();
      const readLoop = (async () => {
        const decoder = new TextDecoder();
        let buf = "";
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            for (const block of buf.split("\n\n").slice(0, -1)) {
              const line = block.split("\n").find(l => l.startsWith("data: "));
              if (line) events.push(JSON.parse(line.slice(6)));
            }
            buf = buf.slice(buf.lastIndexOf("\n\n") + 2);
          }
        } catch {
          // Stream closed on teardown.
        }
      })();

      try {
        const baseEnv = { DAISY_BLOOM_SERVICE_FILE: serviceFile, DAISY_BLOOM_URL: server.url.origin };

        // 1. Create parent root session (--no-open)
        const parentRes = await execCli(
          ["new", "--title", "Parent", "--cwd", repoA, "--no-open"],
          { env: baseEnv, cwd: repoA },
        );
        expect(parentRes.code).toBe(0);
        expect(parentRes.json.ok).toBe(true);
        expect(parentRes.json.opened).toBe(false);
        expect(parentRes.json.session.parentID).toBeNull();
        const parentId: string = parentRes.json.session.id;

        const callerEnv = { ...baseEnv, DAISY_BLOOM_SESSION_ID: parentId };

        // 2. Spawn child 1 in same folder with --prompt --wait (defaults --parent to DAISY_BLOOM_SESSION_ID)
        const child1Res = await execCli(
          ["new", "--title", "Child A", "--prompt", "Say hello", "--wait", "--timeout", "10000"],
          { env: callerEnv, cwd: repoA },
        );
        expect(child1Res.code).toBe(0);
        expect(child1Res.json.opened).toBe(true);
        expect(child1Res.json.focus).toBe(false);
        expect(child1Res.json.session.parentID).toBe(parentId);
        expect(child1Res.json.session.directory).toBe(repoA);
        expect(child1Res.json.status).toBe("done");
        expect(child1Res.json.lastReply).toBe("calc.py defines add and sub.");
        const child1Id: string = child1Res.json.session.id;

        // 3. Spawn child 2 in another folder without --wait, then wait + read --lines 1
        const child2Res = await execCli(
          ["new", "--title", "Child B", "--cwd", repoB, "--prompt", "Inspect B"],
          { env: callerEnv, cwd: repoA },
        );
        expect(child2Res.code).toBe(0);
        expect(child2Res.json.session.parentID).toBe(parentId);
        expect(child2Res.json.session.directory).toBe(repoB);
        const child2Id: string = child2Res.json.session.id;

        const waited = await execCli(["wait", child2Id, "--timeout", "10000"], { env: callerEnv });
        expect(waited.code).toBe(0);
        expect(waited.json.status).toBe("done");

        const read2 = await execCli(["read", child2Id, "--lines", "1"], { env: callerEnv });
        expect(read2.code).toBe(0);
        expect(read2.json.lines).toEqual(["calc.py defines add and sub."]);
        expect(read2.json.lastReply).toBe("calc.py defines add and sub.");

        // 4. Spawn an independent top-level session with --parent none
        const root2Res = await execCli(
          ["new", "--title", "Standalone", "--parent", "none", "--no-open"],
          { env: callerEnv, cwd: repoA },
        );
        expect(root2Res.code).toBe(0);
        expect(root2Res.json.session.parentID).toBeNull();
        const root2Id: string = root2Res.json.session.id;

        // 5. List filtering: --parent current, --parent root, --cwd, --status
        const childrenList = await execCli(["list", "--parent", "current"], { env: callerEnv });
        expect(childrenList.code).toBe(0);
        expect(childrenList.json.sessions.map((s: { id: string }) => s.id).sort()).toEqual([child1Id, child2Id].sort());

        const rootsList = await execCli(["list", "--parent", "root"], { env: callerEnv });
        expect(rootsList.code).toBe(0);
        expect(rootsList.json.sessions.map((s: { id: string }) => s.id).sort()).toEqual([parentId, root2Id].sort());

        const repoBList = await execCli(["list", "--cwd", repoB], { env: callerEnv });
        expect(repoBList.code).toBe(0);
        expect(repoBList.json.sessions.map((s: { id: string }) => s.id)).toEqual([child2Id]);

        const doneList = await execCli(["list", "--status", "done"], { env: callerEnv });
        expect(doneList.code).toBe(0);
        expect(doneList.json.sessions.map((s: { id: string }) => s.id).sort()).toEqual([child1Id, child2Id].sort());

        // 6. `get` without ID inspects DAISY_BLOOM_SESSION_ID and lists its children
        const selfGet = await execCli(["get"], { env: callerEnv });
        expect(selfGet.code).toBe(0);
        expect(selfGet.json.session.id).toBe(parentId);
        expect(selfGet.json.session.children.sort()).toEqual([child1Id, child2Id].sort());

        // 7. `prompt` via stdin `-`, plus `open --focus` clearing unseen, plus `stop`
        const followUp = await execCli(["prompt", child1Id, "-", "--wait", "--timeout", "10000"], {
          env: callerEnv,
          stdin: "Follow up from stdin",
        });
        expect(followUp.code).toBe(0);
        expect(followUp.json.status).toBe("done");

        const focused = await execCli(["open", child1Id, "--focus"], { env: callerEnv });
        expect(focused.code).toBe(0);
        expect(focused.json.focus).toBe(true);

        const afterFocus = await execCli(["get", child1Id], { env: callerEnv });
        expect(afterFocus.json.session.status).toBe("idle");
        expect(afterFocus.json.session.unseen).toBe(false);

        const stopped = await execCli(["stop", child1Id], { env: callerEnv });
        expect(stopped.code).toBe(0);
        expect(stopped.json.stopped).toBe(false);

        // 8. Verify pi.session.open SSE events fired (background for child1/child2, focus for child1)
        await Bun.sleep(50);
        const openEvents = events.filter(e => e.type === "pi.session.open");
        expect(openEvents.map(e => ({
          id: (e.data as { sessionID: string }).sessionID,
          focus: (e.data as { focus: boolean }).focus,
        }))).toEqual([
          { id: child1Id, focus: false },
          { id: child2Id, focus: false },
          { id: child1Id, focus: true },
        ]);

        // 9. Exit codes: 2 for usage errors, 1 for server errors
        const badCmd = await execCli(["unknown"], { env: callerEnv });
        expect(badCmd.code).toBe(2);
        expect(badCmd.errorJson.error).toBe("invalid_arguments");

        const waitWithoutPrompt = await execCli(["new", "--wait"], { env: callerEnv });
        expect(waitWithoutPrompt.code).toBe(2);

        const missingSession = await execCli(["get", "ses_missing123"], { env: callerEnv });
        expect(missingSession.code).toBe(1);
        expect(missingSession.errorJson.error).toBe("session_not_found");
      } finally {
        streamController.abort();
        await readLoop;
        await server.close();
        if (reg.type === "registered") await reg.unregister();
      }
    });
  });

  test("injects DAISY_BLOOM_* env, --skill, and runnable daisy-bloom shim into spawned Pi processes", async () => {
    const root = await mkdtemp(join(tmpdir(), "daisy-bloom-spawn-env-"));
    const repo = join(root, "repo");
    const stateDir = join(root, "state");
    const sessionDir = join(root, "pi-sessions");
    const probeFile = join(root, "probe.json");
    const probeScript = join(root, "probe-pi.js");
    await Promise.all([
      mkdir(repo, { recursive: true }),
      mkdir(stateDir, { recursive: true }),
      mkdir(sessionDir, { recursive: true }),
    ]);

    // Tiny Pi RPC double that records argv/env, persists its reply, and runs `daisy-bloom session get` from PATH.
    await writeFile(
      probeScript,
      `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const readline = require("node:readline");

const args = process.argv.slice(2);
const flag = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const sessionId = flag("--session-id") || "probe";
const sessionFile = flag("--session") || path.join(flag("--session-dir") || process.env.PI_CODING_AGENT_SESSION_DIR, Date.now() + "_" + sessionId + ".jsonl");

const cli = spawnSync("daisy-bloom", ["session", "get"], { encoding: "utf8" });
fs.writeFileSync(${JSON.stringify(probeFile)}, JSON.stringify({
  argv: args,
  sessionId: process.env.DAISY_BLOOM_SESSION_ID,
  url: process.env.DAISY_BLOOM_URL,
  serviceFile: process.env.DAISY_BLOOM_SERVICE_FILE,
  cliStatus: cli.status,
  cliStdout: cli.stdout,
  cliStderr: cli.stderr,
}));

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", line => {
  const cmd = JSON.parse(line);
  if (cmd.type === "get_state") {
    process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: "get_state", success: true, data: { isStreaming: false, sessionFile, sessionId } }) + "\\n");
  } else if (cmd.type === "prompt") {
    process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } }) + "\\n");
    const now = new Date().toISOString();
    const userMsg = { role: "user", content: [{ type: "text", text: cmd.message }], timestamp: Date.now() };
    const asstMsg = { role: "assistant", content: [{ type: "text", text: "probe ok" }], stopReason: "stop", timestamp: Date.now() + 1 };
    fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
    fs.writeFileSync(sessionFile, [
      JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: now, cwd: process.cwd() }),
      JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: now, message: userMsg }),
      JSON.stringify({ type: "message", id: "e2", parentId: "e1", timestamp: now, message: asstMsg }),
    ].join("\\n") + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "message_start", message: asstMsg }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "message_end", message: asstMsg }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_end", messages: [userMsg, asstMsg] }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
  } else {
    process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: cmd.type, success: true }) + "\\n");
  }
});
`,
    );
    await chmod(probeScript, 0o755);

    const saved = {
      DAISY_BLOOM_PI_BIN: process.env.DAISY_BLOOM_PI_BIN,
      PI_CODING_AGENT_SESSION_DIR: process.env.PI_CODING_AGENT_SESSION_DIR,
    };
    process.env.DAISY_BLOOM_PI_BIN = probeScript;
    process.env.PI_CODING_AGENT_SESSION_DIR = sessionDir;

    const password = "spawn-env-password";
    const serviceFile = join(root, "opencode", "service.json");
    const server = startBridgeServer({
      hostname: "127.0.0.1",
      port: 0,
      version: "test",
      password,
      stateDirectory: stateDir,
    });
    const reg = await registerBridgeService(serviceFile, {
      id: "spawn1",
      version: "test",
      url: server.url.origin,
      pid: process.pid,
      password,
    });
    server.setServiceFile(serviceFile);

    try {
      const env = { DAISY_BLOOM_SERVICE_FILE: serviceFile };
      const created = await execCli(
        ["new", "--title", "Env Probe", "--cwd", repo, "--no-open", "--prompt", "ping", "--wait", "--timeout", "10000"],
        { env, cwd: repo },
      );
      expect(created.code).toBe(0);
      expect(created.json.lastReply).toBe("probe ok");

      const probe = await Bun.file(probeFile).json() as {
        argv: string[];
        sessionId: string;
        url: string;
        serviceFile: string;
        cliStatus: number;
        cliStdout: string;
        cliStderr: string;
      };
      expect(probe.sessionId).toBe(created.json.session.id);
      expect(probe.url).toBe(server.url.origin);
      expect(probe.serviceFile).toBe(serviceFile);

      const skillFlagIdx = probe.argv.indexOf("--skill");
      expect(skillFlagIdx).toBeGreaterThan(-1);
      const skillDir = probe.argv[skillFlagIdx + 1]!;
      expect(await Bun.file(join(skillDir, "SKILL.md")).exists()).toBe(true);

      expect(probe.cliStatus).toBe(0);
      const cliOut = JSON.parse(probe.cliStdout);
      expect(cliOut.ok).toBe(true);
      expect(cliOut.session.id).toBe(created.json.session.id);
    } finally {
      await server.close();
      if (reg.type === "registered") await reg.unregister();
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("daisy-bloom connections", () => {
  test("list reads the workspace file and push stays unapproved without --yes", async () => {
    const root = await mkdtemp(join(tmpdir(), "daisy-bloom-connections-cli-"));
    try {
      await mkdir(join(root, ".daisy-bloom"), { recursive: true });
      await writeFile(join(root, ".daisy-bloom", "connections.json"), JSON.stringify({ connections: [
        { id: "ro", platform: "postgres", policy: "read-only" },
        { id: "rw", platform: "airflow" },
      ] }));
      const out: string[] = [];
      const err: string[] = [];
      const io = { cwd: root, env: { XDG_STATE_HOME: join(root, "state") }, stdout: (text: string) => out.push(text), stderr: (text: string) => err.push(text) };

      expect(await runConnectionsCli(["list"], io)).toBe(0);
      expect(JSON.parse(out.join("")).connections.map((entry: { id: string }) => entry.id)).toEqual(["ro", "rw"]);

      expect(await runConnectionsCli(["push", "ro", "--action", "sql", "--payload", "DROP TABLE t"], io)).toBe(1);
      expect(err.at(-1)).toContain("push_denied");
      expect(await runConnectionsCli(["push", "ro"], io)).toBe(2);
      expect(await runConnectionsCli(["inspect", "missing"], io)).toBe(1);
      expect(err.at(-1)).toContain("unknown_connection");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

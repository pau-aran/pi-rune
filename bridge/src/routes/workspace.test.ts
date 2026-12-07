import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGit } from "../local/git";
import { startBridgeServer } from "../server";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

async function makeScratchRepo(): Promise<string> {
  const dir = await makeTempDir("daisy-bloom-ws-repo-");
  await runGit(dir, ["init", "-b", "main"]);
  await mkdir(join(dir, "src"));
  await writeFile(join(dir, "calc.py"), "def add(a, b):\n    return a + b\n");
  await writeFile(join(dir, "README.md"), "# scratch\n");
  await writeFile(join(dir, "src", "util.py"), "VALUE = 1\n");
  await runGit(dir, ["add", "."]);
  await runGit(dir, ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-m", "init"]);
  await writeFile(join(dir, "calc.py"), "def add(a, b):\n    return a + b\n\ndef sub(a, b):\n    return a - b\n");
  return dir;
}

function encodePtyFrame(cols: number, rows: number, input?: string): Uint8Array {
  const payload = input ? new TextEncoder().encode(input) : new Uint8Array(0);
  const out = new Uint8Array(5 + payload.length);
  out[0] = input !== undefined ? 1 : 0;
  out[1] = (cols >> 8) & 0xff;
  out[2] = cols & 0xff;
  out[3] = (rows >> 8) & 0xff;
  out[4] = rows & 0xff;
  out.set(payload, 5);
  return out;
}

async function json<T = any>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

// Keep the user's real Pi session history out of /api/project.
const piAgentDir = process.env.PI_CODING_AGENT_DIR;
beforeAll(async () => {
  process.env.PI_CODING_AGENT_DIR = await realpath(await mkdtemp(join(tmpdir(), "daisy-bloom-ws-agent-")));
});
afterAll(async () => {
  await rm(process.env.PI_CODING_AGENT_DIR!, { recursive: true, force: true });
  if (piAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = piAgentDir;
});

describe("workspace HTTP and WebSocket endpoints", () => {
  test("lists folders that have Pi sessions as projects before Rune opens any", async () => {
    const directory = await makeTempDir("daisy-bloom-pi-project-");
    const bucket = join(process.env.PI_CODING_AGENT_DIR!, "sessions", "--pi-project--");
    await mkdir(bucket, { recursive: true });
    cleanups.push(() => rm(bucket, { recursive: true, force: true }));
    const header = { type: "session", version: 3, id: "pi-history", timestamp: "2026-01-02T03:04:05.000Z", cwd: directory };
    await writeFile(join(bucket, "pi-history.jsonl"), `${JSON.stringify(header)}\n`);
    const server = startBridgeServer({ hostname: "127.0.0.1", port: 0, version: "test" });
    try {
      const projects = await json<Array<{ canonical: string; time: { active: number } }>>(await fetch(`${server.url.origin}/api/project`));
      expect(projects).toEqual([expect.objectContaining({ canonical: directory, time: expect.objectContaining({ active: Date.parse(header.timestamp) }) })]);
    } finally {
      await server.close();
    }
  });

  test("lists previously opened projects on restart before resolving any location", async () => {
    const stateDirectory = await makeTempDir("daisy-bloom-project-state-");
    const directory = await makeTempDir("daisy-bloom-project-");
    const options = { hostname: "127.0.0.1", port: 0, version: "test", stateDirectory };
    const first = startBridgeServer(options);
    let project;
    try {
      const location = await fetch(`${first.url.origin}/api/location?${new URLSearchParams({ "location[directory]": directory })}`);
      expect(location.status).toBe(200);
      const { project: { id } } = await json(location);
      const updated = await fetch(`${first.url.origin}/api/project/${id}`, {
        method: "PATCH", body: JSON.stringify({ name: "Remember me" }),
      });
      expect(updated.status).toBe(200);
      project = await json(updated);
      expect(project).toMatchObject({ id, canonical: directory, name: "Remember me" });
    } finally {
      await first.close();
    }

    const restarted = startBridgeServer(options);
    try {
      const response = await fetch(`${restarted.url.origin}/api/project`);
      expect(response.status).toBe(200);
      expect(await json(response)).toEqual([project]);
    } finally {
      await restarted.close();
    }
  });

  test("starts new terminals in the shell picked in Settings, kept across restarts", async () => {
    const stateDirectory = await makeTempDir("daisy-bloom-shell-state-");
    const directory = await makeTempDir("daisy-bloom-shell-");
    const options = { hostname: "127.0.0.1", port: 0, version: "test", stateDirectory };
    const picked = process.platform === "win32" ? (process.env.COMSPEC ?? "C:\\Windows\\System32\\cmd.exe") : "/bin/sh";
    const first = startBridgeServer(options);
    try {
      const base = first.url.origin;
      expect(await json(await fetch(`${base}/api/config`))).toEqual([]);
      const saved = await fetch(`${base}/api/experimental/config`, { method: "PATCH", body: JSON.stringify({ shell: picked }) });
      expect(saved.status).toBe(204);
      const created = await fetch(`${base}/api/experimental/session/ses_shell_test/terminal`, {
        method: "POST",
        body: JSON.stringify({ args: [], title: "Terminal 1", env: {}, cwd: directory, size: { cols: 80, rows: 24 } }),
      });
      expect(created.status).toBe(200);
      const { data: pty } = await json<{ data: { id: string; command: string } }>(created);
      expect(pty.command.toLowerCase()).toBe(picked.toLowerCase());
      await fetch(`${base}/api/experimental/persistent-pty/${pty.id}`, { method: "DELETE" });
    } finally {
      await first.close();
    }

    const restarted = startBridgeServer(options);
    try {
      const base = restarted.url.origin;
      expect(await json(await fetch(`${base}/api/config`))).toEqual([{ type: "document", info: { shell: picked } }]);
      const auto = await fetch(`${base}/api/experimental/config`, { method: "PATCH", body: JSON.stringify({ shell: null }) });
      expect(auto.status).toBe(204);
      expect(await json(await fetch(`${base}/api/config`))).toEqual([]);
    } finally {
      await restarted.close();
    }
  });

  test("serves location, project, fs, vcs, worktree, shell, and ticketed persistent-pty against a temp git repo", async () => {
    const repo = await makeScratchRepo();
    const outside = await makeTempDir("daisy-bloom-ws-outside-");
    await writeFile(join(outside, "secret.txt"), "do not leak");
    let leakPath = "leak-link.txt";
    try {
      await symlink(join(outside, "secret.txt"), join(repo, leakPath));
    } catch (error) {
      if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
      await symlink(outside, join(repo, "leak-dir"), "junction");
      leakPath = "leak-dir/secret.txt";
    }

    const password = "ws-test-password";
    const auth = { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` };
    const server = startBridgeServer({ hostname: "127.0.0.1", port: 0, version: "test", password });
    cleanups.push(() => server.close());

    const base = server.url.origin;
    const locQuery = `location%5Bdirectory%5D=${encodeURIComponent(repo)}`;

    // 1. /api/info advertises persistentPty
    const infoRes = await fetch(`${base}/api/info`, { headers: auth });
    expect(infoRes.status).toBe(200);
    expect(await json(infoRes)).toMatchObject({ capabilities: { persistentPty: true } });

    // 2. Location + Project + SSE events
    const sse = await fetch(`${base}/api/event`, { headers: auth });
    const sseReader = sse.body!.pipeThrough(new TextDecoderStream()).getReader();
    const events: Array<Record<string, unknown>> = [];
    const ssePump = (async () => {
      let buf = "";
      while (true) {
        const chunk = await sseReader.read();
        if (chunk.done) break;
        buf += chunk.value;
        while (buf.includes("\n\n")) {
          const idx = buf.indexOf("\n\n");
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (block.startsWith("data: ")) events.push(JSON.parse(block.slice(6)));
        }
      }
    })();
    cleanups.push(async () => {
      await sseReader.cancel();
      await ssePump.catch(() => {});
    });

    const locRes = await fetch(`${base}/api/location?${locQuery}`, { headers: auth });
    expect(locRes.status).toBe(200);
    const loc = await json<{ directory: string; project: { id: string; directory: string; canonical: string } }>(locRes);
    expect(loc.directory).toBe(repo);
    expect(loc.project.directory).toBe(repo);
    expect(loc.project.canonical).toBe(repo);
    expect(loc.project.id).toMatch(/^[a-f0-9]{40}$/);
    const projectID = loc.project.id;

    const projRes = await fetch(`${base}/api/project`, { headers: auth });
    expect(projRes.status).toBe(200);
    const projects = await json<Array<{ id: string; canonical: string; vcs?: string }>>(projRes);
    expect(projects).toHaveLength(1);
    expect(projects[0]).toMatchObject({ id: projectID, canonical: repo, vcs: "git" });

    const patchProj = await fetch(`${base}/api/project/${projectID}`, {
      method: "PATCH",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ name: "Scratch" }),
    });
    expect(patchProj.status).toBe(200);
    expect(await patchProj.json()).toMatchObject({ id: projectID, name: "Scratch" });

    // 3. FS list, read, path-escape attempts, find, watch
    const listRes = await fetch(`${base}/api/fs/list?${locQuery}`, { headers: auth });
    expect(listRes.status).toBe(200);
    const listed = await json(listRes);
    expect(listed.location).toEqual({ directory: repo });
    expect(listed.data).toContainEqual({ path: "calc.py", type: "file" });
    expect(listed.data).toContainEqual({ path: "src/", type: "directory" });

    const subListRes = await fetch(`${base}/api/fs/list?${locQuery}&path=src`, { headers: auth });
    expect(subListRes.status).toBe(200);
    expect((await json(subListRes)).data).toEqual([{ path: "src/util.py", type: "file" }]);

    const readRes = await fetch(`${base}/api/fs/read/calc.py?${locQuery}`, { headers: auth });
    expect(readRes.status).toBe(200);
    expect(readRes.headers.get("content-type")).toBe("application/octet-stream");
    expect(await readRes.text()).toContain("def sub(a, b):");

    // Symlink escape attempt must be rejected (403)
    const symlinkEscape = await fetch(`${base}/api/fs/read/${leakPath}?${locQuery}`, { headers: auth });
    expect(symlinkEscape.status).toBe(403);

    // Encoded traversal escape attempt must be rejected (400 or 403 — never 200)
    const encodedEscape = await fetch(`${base}/api/fs/read/..%2Fsecret.txt?${locQuery}`, { headers: auth });
    expect(encodedEscape.status).toBeGreaterThanOrEqual(400);
    expect(encodedEscape.status).toBeLessThan(500);

    const findRes = await fetch(`${base}/api/fs/find?${locQuery}&query=util&type=file&limit=10`, { headers: auth });
    expect(findRes.status).toBe(200);
    expect((await json(findRes)).data).toEqual([{ path: "src/util.py", type: "file" }]);

    const watchRes = await fetch(`${base}/api/experimental/fs/watch?${locQuery}`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ path: "calc.py" }),
    });
    expect(watchRes.status).toBe(204);
    const unwatchRes = await fetch(`${base}/api/experimental/fs/watch?${locQuery}`, {
      method: "DELETE",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ path: "calc.py" }),
    });
    expect(unwatchRes.status).toBe(204);

    // 4. VCS info, status, branch, diff, base
    const vcsRes = await fetch(`${base}/api/vcs?${locQuery}`, { headers: auth });
    expect(vcsRes.status).toBe(200);
    expect(await json(vcsRes)).toEqual({
      location: { directory: repo },
      data: { provider: "git", branch: { current: "main", default: "main" } },
    });

    const statusRes = await fetch(`${base}/api/vcs/status?${locQuery}`, { headers: auth });
    expect(statusRes.status).toBe(200);
    expect((await json(statusRes)).data).toContainEqual({
      file: "calc.py",
      additions: 3,
      deletions: 0,
      status: "modified",
    });

    const branchRes = await fetch(`${base}/api/vcs/branch?${locQuery}&search=ma&limit=10`, { headers: auth });
    expect(branchRes.status).toBe(200);
    expect((await json(branchRes)).data).toEqual(["main"]);

    const diffRes = await fetch(`${base}/api/vcs/diff?${locQuery}&mode=working&untracked=folders`, { headers: auth });
    expect(diffRes.status).toBe(200);
    const diffs = (await json(diffRes)).data;
    expect(diffs.find((d: { file: string }) => d.file === "calc.py")).toMatchObject({
      file: "calc.py",
      additions: 3,
      deletions: 0,
      status: "modified",
    });

    const baseRes = await fetch(`${base}/api/vcs/base?${locQuery}`, { headers: auth });
    expect(baseRes.status).toBe(200);
    expect((await json(baseRes)).data).toMatchObject({ name: "main", source: "default" });

    // 5. Worktrees (list, create, refresh, delete)
    const wtListRes = await fetch(`${base}/api/worktree?projectID=${projectID}`, { headers: auth });
    expect(wtListRes.status).toBe(200);
    expect(await json(wtListRes)).toEqual([{ directory: repo }]);

    const wtDir = join(outside, "linked-wt");
    const wtCreateRes = await fetch(`${base}/api/worktree`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ projectID, branch: "wt-test", directory: wtDir }),
    });
    expect(wtCreateRes.status).toBe(200);
    expect(await json(wtCreateRes)).toEqual({ directory: wtDir });

    const wtRefreshRes = await fetch(`${base}/api/worktree/refresh`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ projectID }),
    });
    expect(wtRefreshRes.status).toBe(204);

    const wtDeleteRes = await fetch(`${base}/api/worktree`, {
      method: "DELETE",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ projectID, directory: wtDir, force: true }),
    });
    expect(wtDeleteRes.status).toBe(204);

    // 6. Shell & Shell config
    const shellRes = await fetch(`${base}/api/shell?${locQuery}`, { headers: auth });
    expect(shellRes.status).toBe(200);
    expect(await json(shellRes)).toEqual({ location: { directory: repo }, data: [] });

    const configShellRes = await fetch(`${base}/api/config/shell`, { headers: auth });
    expect(configShellRes.status).toBe(200);
    const shells = await json<Array<{ path: string }>>(configShellRes);
    expect(Array.isArray(shells)).toBe(true);
    expect(shells.length).toBeGreaterThan(0);

    // 7. Persistent PTY: list, create, snapshot, connect-token, ticketed WebSocket (no Basic auth), rename, delete
    const sessionID = "ses_workspace_test";
    const termList0 = await fetch(`${base}/api/experimental/session/${sessionID}/terminal`, { headers: auth });
    expect(termList0.status).toBe(200);
    expect(await json(termList0)).toEqual({ data: [] });

    const termCreate = await fetch(`${base}/api/experimental/session/${sessionID}/terminal`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ args: [], title: "Terminal 1", env: {}, cwd: repo, size: { cols: 80, rows: 24 } }),
    });
    expect(termCreate.status).toBe(200);
    const createdPty = (await json(termCreate)).data;
    const ptyID = createdPty.id as string;
    expect(ptyID).toMatch(/^pty_persistent_/);
    cleanups.push(async () => {
      await fetch(`${base}/api/experimental/persistent-pty/${ptyID}`, { method: "DELETE", headers: auth }).catch(() => {});
    });

    const snapRes = await fetch(`${base}/api/experimental/persistent-pty/${ptyID}/snapshot`, { headers: auth });
    expect(snapRes.status).toBe(200);
    expect((await json(snapRes)).data.info.id).toBe(ptyID);

    // Connect without valid ticket must fail with 401
    const badWsRes = await fetch(`${base}/api/experimental/persistent-pty/${ptyID}/connect?ticket=bogus`);
    expect(badWsRes.status).toBe(401);

    const tokenRes = await fetch(`${base}/api/experimental/persistent-pty/${ptyID}/connect-token`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json", "x-opencode-ticket": "1" },
      body: "{}",
    });
    expect(tokenRes.status).toBe(200);
    const { ticket } = (await json(tokenRes)).data;

    // WebSocket connects WITHOUT Authorization header, using only the single-use ticket
    const wsUrl = `ws://127.0.0.1:${server.port}/api/experimental/persistent-pty/${ptyID}/connect?ticket=${encodeURIComponent(ticket)}&cursor=0&attachment_id=rune-test&takeover=true&input_protocol=1`;
    const ws = new WebSocket(wsUrl);
    ws.binaryType = "arraybuffer";
    cleanups.push(() => ws.close());

    const wsMsgs: Array<Record<string, unknown>> = [];
    let termOut = "";
    const dec = new TextDecoder();
    ws.addEventListener("message", (ev) => {
      if (typeof ev.data === "string") wsMsgs.push(JSON.parse(ev.data));
      else if (ev.data instanceof ArrayBuffer) termOut += dec.decode(new Uint8Array(ev.data), { stream: true });
    });
    await new Promise<void>((res, rej) => {
      ws.addEventListener("open", () => res());
      ws.addEventListener("error", () => rej(new Error("WS connect failed")));
    });

    const waitFor = async (fn: () => boolean) => {
      const end = Date.now() + 3000;
      while (Date.now() < end && !fn()) await Bun.sleep(20);
      expect(fn()).toBe(true);
    };

    await waitFor(() => wsMsgs.some((m) => m.type === "replay_complete"));
    ws.send(encodePtyFrame(90, 30, "echo WORKSPACE_ROUTE_OK\n"));
    await waitFor(() => termOut.includes("WORKSPACE_ROUTE_OK"));

    const renameRes = await fetch(`${base}/api/experimental/persistent-pty/${ptyID}`, {
      method: "PUT",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ title: "Shell A" }),
    });
    expect(renameRes.status).toBe(200);
    expect((await json(renameRes)).data.title).toBe("Shell A");

    const delRes = await fetch(`${base}/api/experimental/persistent-pty/${ptyID}`, {
      method: "DELETE",
      headers: auth,
    });
    expect(delRes.status).toBe(204);

    // Check key SSE events arrived
    await waitFor(() => events.some((e) => e.type === "persistent-pty.added"));
    expect(events.map((e) => e.type)).toContain("worktree.resolved");
    expect(events.map((e) => e.type)).toContain("project.updated");
    expect(events.map((e) => e.type)).toContain("vcs.branch.updated");
    expect(events.map((e) => e.type)).toContain("persistent-pty.added");
  }, 30_000);
});

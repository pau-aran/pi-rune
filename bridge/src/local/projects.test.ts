import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../events";
import { runGit } from "./git";
import { ProjectRegistry } from "./projects";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

async function makeGitRepo(): Promise<string> {
  const dir = await makeTempDir("daisy-bloom-proj-git-");
  await runGit(dir, ["init", "-b", "main"]);
  await writeFile(join(dir, "README.md"), "# test\n");
  await runGit(dir, ["add", "."]);
  await runGit(dir, ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-m", "init"]);
  return dir;
}

function collectEvents(bus: EventBus) {
  const received: Array<Record<string, unknown>> = [];
  const response = bus.stream();
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  const done = (async () => {
    let buffer = "";
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += chunk.value;
      while (buffer.includes("\n\n")) {
        const idx = buffer.indexOf("\n\n");
        const block = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        if (block.startsWith("data: ")) received.push(JSON.parse(block.slice(6)));
      }
    }
  })();
  return {
    received,
    stop: async () => {
      await reader.cancel();
      await done.catch(() => {});
    },
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("ProjectRegistry", () => {
  test("resolves a git repo subdirectory to its root project and emits opening events once", async () => {
    const repo = await makeGitRepo();
    const sub = join(repo, "sub");
    await mkdir(sub);
    const bus = new EventBus();
    const capture = collectEvents(bus);
    try {
      const registry = new ProjectRegistry(bus);
      const location = await registry.resolveLocation(sub);

      expect(location).toEqual({
        directory: sub,
        project: { id: expect.stringMatching(/^[a-f0-9]{40}$/), directory: repo, canonical: repo },
      });
      expect(registry.listProjects()).toHaveLength(1);
      expect(registry.listProjects()[0]).toMatchObject({ id: location.project.id, canonical: repo, vcs: "git", sandboxes: [] });

      // Second lookup does not re-emit initial open events.
      await registry.resolveLocation(sub);
      await Bun.sleep(20);

      const types = capture.received.map((e) => e.type);
      expect(types).toEqual(["server.connected", "worktree.resolved", "project.updated", "vcs.branch.updated"]);
      expect(capture.received[1]).toMatchObject({
        type: "worktree.resolved",
        data: { projectID: location.project.id, directory: sub },
        durable: { aggregateID: location.project.id, version: 1 },
      });
      expect(capture.received[2]).toMatchObject({
        type: "project.updated",
        location: { directory: sub },
      });
      expect(capture.received[3]).toEqual(expect.objectContaining({
        type: "vcs.branch.updated",
        location: { directory: sub },
        data: { branch: "main" },
      }));
    } finally {
      await capture.stop();
    }
  });

  test("resolves a non-git directory without vcs and lists empty worktrees", async () => {
    const dir = await makeTempDir("daisy-bloom-proj-plain-");
    const registry = new ProjectRegistry(new EventBus());
    const location = await registry.resolveLocation(dir);

    expect(location.directory).toBe(dir);
    expect(location.project.canonical).toBe(dir);
    expect(registry.listProjects()[0]?.vcs).toBeUndefined();
    expect(await registry.listWorktrees(location.project.id)).toEqual([]);
  });

  test("creates, lists, and removes git worktrees and updates project sandboxes", async () => {
    const repo = await makeGitRepo();
    const wtBase = await makeTempDir("daisy-bloom-wt-base-");
    const registry = new ProjectRegistry(new EventBus(), { worktreeBase: wtBase });
    const { project } = await registry.resolveLocation(repo);

    expect(await registry.listWorktrees(project.id)).toEqual([{ directory: repo }]);

    const created = await registry.createWorktree({ projectID: project.id, branch: "feature-wt", name: "feature" });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const listed = await registry.listWorktrees(project.id);
    expect(listed.map((w) => w.directory)).toEqual([repo, created.directory]);
    expect(registry.listProjects()[0]?.sandboxes).toEqual([created.directory]);

    const removed = await registry.removeWorktree({ projectID: project.id, directory: created.directory, force: true });
    expect(removed).toEqual({ ok: true });
    expect(await registry.listWorktrees(project.id)).toEqual([{ directory: repo }]);
    expect(registry.listProjects()[0]?.sandboxes).toEqual([]);
  });

  test("resolves locations while another bridge holds the shared projects database", async () => {
    const state = await makeTempDir("daisy-bloom-proj-state-");
    const dir = await makeTempDir("daisy-bloom-proj-busy-");
    const first = new ProjectRegistry(new EventBus(), { stateDirectory: state });
    const { project } = await first.resolveLocation(dir);
    first.updateProject(project.id, { name: "kept" });

    const other = new Database(join(state, "projects.sqlite"));
    other.run("BEGIN IMMEDIATE");
    other.run("UPDATE project SET info = info");
    const second = new ProjectRegistry(new EventBus(), { stateDirectory: state });
    try {
      const started = performance.now();
      const location = await second.resolveLocation(dir);
      expect(location.project.id).toBe(project.id);
      expect(performance.now() - started).toBeLessThan(2_000);
      expect(second.listProjects()[0]?.name).toBe("kept");
    } finally {
      other.run("ROLLBACK");
      other.close();
      first.close();
      second.close();
    }
  });

  test("lists existing folders from Pi's session history, most recent first, ignoring deleted ones", async () => {
    const older = await makeTempDir("daisy-bloom-proj-older-");
    const newer = await makeTempDir("daisy-bloom-proj-newer-");
    const deleted = join(older, "deleted");
    const registry = new ProjectRegistry(new EventBus());
    try {
      await registry.importPiHistory([
        { cwd: newer, lastActivityAt: 2_000 },
        { cwd: older, lastActivityAt: 1_000 },
        { cwd: deleted, lastActivityAt: 3_000 },
        { cwd: older, lastActivityAt: 1_500 },
      ]);
      const listed = registry.listProjects();
      expect(listed.map(project => project.canonical)).toEqual([newer, older]);
      expect(listed.map(project => project.time.active)).toEqual([2_000, 1_500]);

      // Reading a location keeps the order; newer session activity moves the folder up, older does not.
      await registry.resolveLocation(older);
      expect(registry.listProjects()[0]?.canonical).toBe(newer);
      await registry.resolveLocation(older, 3_000);
      await registry.resolveLocation(older, 1_000);
      expect(registry.listProjects().map(project => project.time.active)).toEqual([3_000, 2_000]);
    } finally {
      registry.close();
    }
  });
});

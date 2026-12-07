import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGit } from "./git";
import { defaultShellCommand, detectAvailableShells } from "./shell";
import { getVcsBase, getVcsBranches, getVcsDiff, getVcsInfo, getVcsStatus, initVcs } from "./vcs";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

async function makeRepoWithChanges(): Promise<string> {
  const dir = await makeTempDir("daisy-bloom-vcs-");
  await runGit(dir, ["init", "-b", "main"]);
  await writeFile(join(dir, "calc.py"), "def add(a, b):\n    return a + b\n");
  await writeFile(join(dir, "keep.txt"), "old\n");
  await runGit(dir, ["add", "."]);
  await runGit(dir, ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-m", "init"]);

  // Uncommitted modification matching scratch-repo.sh
  await writeFile(join(dir, "calc.py"), "def add(a, b):\n    return a + b\n\ndef sub(a, b):\n    return a - b\n");
  // Untracked file and untracked directory
  await writeFile(join(dir, "notes.txt"), "line1\nline2\n");
  await mkdir(join(dir, "extra"));
  await writeFile(join(dir, "extra", "a.txt"), "hello\n");
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("local vcs and shell", () => {
  test("returns empty branch outside git and git info inside a repo", async () => {
    const plain = await makeTempDir("daisy-bloom-vcs-plain-");
    expect(await getVcsInfo(plain)).toEqual({ branch: {} });
    expect(await getVcsStatus(plain)).toEqual([]);
    expect(await getVcsBranches(plain)).toEqual([]);
    expect(await getVcsBase(plain)).toBeNull();

    expect(await initVcs(plain)).toBe(true);
    expect((await getVcsInfo(plain)).provider).toBe("git");

    const repo = await makeRepoWithChanges();
    expect(await getVcsInfo(repo)).toEqual({
      provider: "git",
      branch: { current: "main", default: "main" },
    });
    const base = await getVcsBase(repo);
    expect(base).toMatchObject({ name: "main", source: "default", ref: expect.stringMatching(/^[a-f0-9]{40}$/) });
  });

  test("lists and filters branches", async () => {
    const repo = await makeRepoWithChanges();
    await runGit(repo, ["branch", "feature/login"]);
    await runGit(repo, ["branch", "bugfix/typo"]);

    const all = await getVcsBranches(repo);
    expect(all).toContain("main");
    expect(all).toContain("feature/login");
    expect(all).toContain("bugfix/typo");

    expect(await getVcsBranches(repo, "feat")).toEqual(["feature/login"]);
  });

  test("computes working diff with untracked folders vs files and status counts", async () => {
    const repo = await makeRepoWithChanges();

    const folderDiff = await getVcsDiff(repo, { mode: "working", untracked: "folders" });
    const calc = folderDiff.find((d) => d.file === "calc.py");
    expect(calc).toMatchObject({ file: "calc.py", additions: 3, deletions: 0, status: "modified" });
    expect(calc?.patch).toContain("+def sub(a, b):");

    expect(folderDiff.find((d) => d.file === "notes.txt")).toMatchObject({
      file: "notes.txt",
      additions: 2,
      deletions: 0,
      status: "added",
    });
    expect(folderDiff.find((d) => d.file === "extra/")).toEqual({
      file: "extra/",
      patch: "",
      additions: 0,
      deletions: 0,
      status: "added",
    });

    const status = await getVcsStatus(repo);
    expect(status.find((s) => s.file === "calc.py")).toEqual({
      file: "calc.py",
      additions: 3,
      deletions: 0,
      status: "modified",
    });
    expect(status.find((s) => s.file === "extra/a.txt")).toEqual({
      file: "extra/a.txt",
      additions: 1,
      deletions: 0,
      status: "added",
    });
  });

  test("computes committed and branch diffs against default branch", async () => {
    const repo = await makeRepoWithChanges();
    await runGit(repo, ["checkout", "-b", "feature"]);
    await writeFile(join(repo, "keep.txt"), "new\n");
    await runGit(repo, ["add", "keep.txt"]);
    await runGit(repo, ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-m", "edit keep"]);

    const committed = await getVcsDiff(repo, { mode: "committed" });
    expect(committed.map((d) => d.file)).toEqual(["keep.txt"]);
    expect(committed[0]).toMatchObject({ additions: 1, deletions: 1, status: "modified" });

    const branch = await getVcsDiff(repo, { mode: "branch", untracked: "folders" });
    expect(branch.map((d) => d.file)).toContain("keep.txt");
    expect(branch.map((d) => d.file)).toContain("calc.py");
  }, 15_000);

  test("detects at least one available shell and a default shell command", async () => {
    const shells = await detectAvailableShells();
    expect(shells.length).toBeGreaterThan(0);
    expect(shells[0]?.acceptable).toBe(true);
    expect(await defaultShellCommand()).toBeTruthy();
  });
});

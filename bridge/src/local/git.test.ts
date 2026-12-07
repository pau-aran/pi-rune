import { describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitWorktreeDirs, runGit } from "./git";

function liveGitChildren(): number {
  const out = Bun.spawnSync(["ps", "--ppid", String(process.pid), "-o", "comm="]).stdout.toString();
  return out.split("\n").filter((name) => name.trim() === "git").length;
}

describe("runGit", () => {
  test.skipIf(process.platform === "win32")("runs at most eight git processes at once and awaits every one", async () => {
    let peak = 0;
    const sampler = setInterval(() => { peak = Math.max(peak, liveGitChildren()); }, 20);
    const results = await Promise.all(
      Array.from({ length: 24 }, () => runGit(tmpdir(), ["-c", "alias.hold=!sleep 0.2", "hold"])),
    );
    clearInterval(sampler);

    expect(results.every((result) => result.ok)).toBe(true);
    expect(peak).toBeGreaterThan(0);
    expect(peak).toBeLessThanOrEqual(8);
    expect(liveGitChildren()).toBe(0);
  });
});

describe("gitWorktreeDirs", () => {
  test("lists working folders only, leaving out the bare repository of a `.bare` layout", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "daisy-bloom-bare-")));
    try {
      const bare = join(root, ".bare");
      const main = join(root, "main");
      await runGit(root, ["init", "--bare", "-b", "main", bare]);
      await runGit(bare, ["worktree", "add", "--orphan", "-b", "main", main]);
      expect(await gitWorktreeDirs(main)).toEqual([main]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

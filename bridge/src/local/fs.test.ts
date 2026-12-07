import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../events";
import { FileWatcher, findFiles, listDirectory, readFileBytes } from "./fs";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("local fs", () => {
  test("lists root and subdirectories with POSIX paths and trailing slashes on dirs", async () => {
    const root = await makeTempDir("daisy-bloom-fs-list-");
    await mkdir(join(root, "src"));
    await mkdir(join(root, ".git"));
    await writeFile(join(root, "README.md"), "# hi\n");
    await writeFile(join(root, "calc.py"), "x = 1\n");
    await writeFile(join(root, "src", "app.ts"), "export {};\n");

    const top = await listDirectory(root);
    expect(top.ok).toBe(true);
    if (top.ok) {
      expect(top.entries).toEqual([
        { path: ".git/", type: "directory" },
        { path: "src/", type: "directory" },
        { path: "calc.py", type: "file" },
        { path: "README.md", type: "file" },
      ]);
    }

    const sub = await listDirectory(root, "src");
    expect(sub.ok).toBe(true);
    if (sub.ok) {
      expect(sub.entries).toEqual([{ path: "src/app.ts", type: "file" }]);
    }
  });

  test("reads files inside root and rejects traversal and symlink escapes", async () => {
    const root = await makeTempDir("daisy-bloom-fs-root-");
    const outside = await makeTempDir("daisy-bloom-fs-outside-");
    await writeFile(join(root, "hello.txt"), "hello world");
    await writeFile(join(root, "..dots.txt"), "leading dots allowed");
    await writeFile(join(outside, "secret.txt"), "top secret");

    let escapePath = "escape-link.txt";
    let insidePath = "inside-link.txt";
    try {
      await symlink(join(outside, "secret.txt"), join(root, escapePath));
      await symlink(join(root, "hello.txt"), join(root, insidePath));
    } catch (error) {
      if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
      // Unprivileged Windows accounts cannot create file symlinks without Developer Mode, but junctions work.
      await mkdir(join(root, "sub"));
      await writeFile(join(root, "sub", "hello.txt"), "hello world");
      await symlink(outside, join(root, "escape-dir"), "junction");
      await symlink(join(root, "sub"), join(root, "inside-dir"), "junction");
      escapePath = "escape-dir/secret.txt";
      insidePath = "inside-dir/hello.txt";
    }

    const ok = await readFileBytes(root, "hello.txt");
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(new TextDecoder().decode(ok.bytes)).toBe("hello world");

    const dots = await readFileBytes(root, "..dots.txt");
    expect(dots.ok).toBe(true);

    const insideLink = await readFileBytes(root, insidePath);
    expect(insideLink.ok).toBe(true);

    const traversal = await readFileBytes(root, "../secret.txt");
    expect(traversal).toEqual({ ok: false, reason: "outside" });

    const encodedTraversal = await readFileBytes(root, "..%2Fsecret.txt");
    expect(encodedTraversal).toEqual({ ok: false, reason: "bad-path" });

    const symlinkEscape = await readFileBytes(root, escapePath);
    expect(symlinkEscape).toEqual({ ok: false, reason: "outside" });

    const missing = await readFileBytes(root, "does-not-exist.txt");
    expect(missing).toEqual({ ok: false, reason: "not-found" });
  });

  test("finds files matching query while skipping .git and respecting type and limit", async () => {
    const root = await makeTempDir("daisy-bloom-fs-find-");
    await mkdir(join(root, ".git"));
    await mkdir(join(root, "src", "utils"), { recursive: true });
    await writeFile(join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
    await writeFile(join(root, "calc.py"), "pass\n");
    await writeFile(join(root, "src", "calculator.ts"), "export {};\n");
    await writeFile(join(root, "src", "utils", "math.ts"), "export {};\n");

    const found = await findFiles(root, { query: "calc", type: "file", limit: 10 });
    expect(found.ok).toBe(true);
    if (found.ok) {
      expect(found.entries.map((e) => e.path)).toEqual(["calc.py", "src/calculator.ts"]);
    }

    const dirs = await findFiles(root, { query: "util", type: "directory", limit: 5 });
    expect(dirs.ok).toBe(true);
    if (dirs.ok) {
      expect(dirs.entries).toEqual([{ path: "src/utils/", type: "directory" }]);
    }

    const headSearch = await findFiles(root, { query: "HEAD", type: "file", limit: 5 });
    expect(headSearch.ok).toBe(true);
    if (headSearch.ok) expect(headSearch.entries).toEqual([]);
  });

  test("FileWatcher emits filesystem.changed with location when a watched file changes", async () => {
    const root = await makeTempDir("daisy-bloom-fs-watch-");
    const file = join(root, "calc.py");
    await writeFile(file, "x = 1\n");

    const bus = new EventBus();
    const received: Array<Record<string, unknown>> = [];
    const reader = bus.stream().body!.pipeThrough(new TextDecoderStream()).getReader();
    const pump = (async () => {
      let buf = "";
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buf += chunk.value;
        while (buf.includes("\n\n")) {
          const idx = buf.indexOf("\n\n");
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (block.startsWith("data: ")) received.push(JSON.parse(block.slice(6)));
        }
      }
    })();

    const watcher = new FileWatcher(bus);
    try {
      expect(await watcher.watch(root, "calc.py")).toBe("ok");
      // Second watch on same file is idempotent.
      expect(await watcher.watch(root, "calc.py")).toBe("ok");
      await writeFile(file, "x = 2\n");

      const deadline = Date.now() + 2000;
      while (Date.now() < deadline && !received.some((e) => e.type === "filesystem.changed")) {
        await Bun.sleep(25);
      }

      const ev = received.find((e) => e.type === "filesystem.changed");
      expect(ev).toMatchObject({
        type: "filesystem.changed",
        location: { directory: root },
        data: { file: "calc.py", event: "change" },
      });
    } finally {
      watcher.closeAll();
      await reader.cancel();
      await pump.catch(() => {});
    }
  });
});

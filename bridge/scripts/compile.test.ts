import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const bridgeDir = resolve(import.meta.dir, "..");

async function waitForRegistration(file: string, proc: Bun.Subprocess) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && proc.exitCode === null) {
    if (await Bun.file(file).exists()) return Bun.file(file).json();
    await Bun.sleep(20);
  }
  throw new Error("Compiled bridge did not publish its service registration");
}

test("compiled standalone bridge handles --version, managed serve, sqlite WAL, and PTY", async () => {
  const work = await mkdtemp(join(tmpdir(), "daisy-bloom-compile-test-"));
  const state = join(work, "state");
  const binName = process.platform === "win32" ? "daisy-bloom-bridge.exe" : "daisy-bloom-bridge";
  const outfile = join(work, binName);
  const version = "1.2.3-compile-test";
  try {
    const build = Bun.spawnSync(
      [process.execPath, "run", "scripts/compile.ts", "--outfile", outfile],
      {
        cwd: bridgeDir,
        env: { ...process.env, OPENCODE_RUNE_VERSION: version },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(build.exitCode).toBe(0);

    const ver = Bun.spawnSync([outfile, "--version"], {
      cwd: work,
      env: { ...process.env, OPENCODE_VERSION: "" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(ver.exitCode).toBe(0);
    expect(ver.stdout.toString("utf8").trim()).toBe(version);

    const regFile = join(state, "opencode", "service.json");
    const service = Bun.spawn([outfile, "serve", "--service", "--hostname", "127.0.0.1", "--port", "0"], {
      cwd: work,
      env: {
        ...process.env,
        XDG_STATE_HOME: state,
        RUNE_DIRS_ROOT: state,
        OPENCODE_VERSION: "",
        OPENCODE_DESKTOP_SERVER_CHANNEL: "",
      },
      stdout: "ignore",
      stderr: "pipe",
    });
    try {
      const reg = await waitForRegistration(regFile, service);
      expect(reg.version).toBe(version);
      expect(reg.pid).toBe(service.pid);

      const auth = `Basic ${Buffer.from(`opencode:${reg.password}`).toString("base64")}`;
      const headers = { authorization: auth };

      const infoRes = await fetch(`${reg.url}/api/info`, { headers, signal: AbortSignal.timeout(2000) });
      expect(infoRes.status).toBe(200);
      expect(await infoRes.json()).toMatchObject({ version, pid: service.pid });

      // Exercise bun:sqlite + WAL (projects.sqlite under stateDirectory)
      const locRes = await fetch(
        `${reg.url}/api/location?directory=${encodeURIComponent(work)}`,
        { headers, signal: AbortSignal.timeout(2000) },
      );
      expect(locRes.status).toBe(200);
      expect(await Bun.file(join(state, "daisy-bloom", "projects.sqlite")).exists()).toBe(true);

      // Exercise Bun.Terminal PTY creation and cleanup under --compile
      const ptyRes = await fetch(
        `${reg.url}/api/experimental/session/ses_compile_test/terminal`,
        {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ title: "Compiled PTY", args: [], env: {}, cwd: work, size: { cols: 80, rows: 24 } }),
          signal: AbortSignal.timeout(2000),
        },
      );
      expect(ptyRes.status).toBe(200);
      const pty = (await ptyRes.json()) as { data: { id: string } };
      expect(pty.data.id).toBeTruthy();

      const delRes = await fetch(
        `${reg.url}/api/experimental/persistent-pty/${encodeURIComponent(pty.data.id)}`,
        { method: "DELETE", headers, signal: AbortSignal.timeout(2000) },
      );
      expect(delRes.status).toBe(204);
    } finally {
      service.kill();
      await service.exited;
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}, 20000);

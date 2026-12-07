import { expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function waitForRegistration(file: string, process: Bun.Subprocess) {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && process.exitCode === null) {
    if (await Bun.file(file).exists()) return Bun.file(file).json();
    await Bun.sleep(20);
  }
  throw new Error("Bridge did not publish its service registration");
}

test("managed serve registers a private, authenticated HTTP service with an SSE handshake", async () => {
  const state = await mkdtemp(join(tmpdir(), "daisy-bloom-test-"));
  const file = join(state, "opencode", "service-local.json");
  const service = Bun.spawn([process.execPath, "run", "src/index.ts", "serve", "--service", "--port", "0"], {
    cwd: join(import.meta.dir, ".."),
    env: { ...process.env, XDG_STATE_HOME: state, OPENCODE_VERSION: "test-dev", OPENCODE_DESKTOP_SERVER_CHANNEL: "local" },
    stdout: "ignore",
    stderr: "inherit",
  });
  try {
    const registration = await waitForRegistration(file, service);
    expect(registration).toEqual({
      id: expect.stringMatching(/^[a-f0-9]{16}$/),
      version: "test-dev",
      url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/),
      pid: service.pid,
      password: expect.stringMatching(/^[A-Za-z0-9_-]+$/),
    });
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);

    const basic = (username: string, password: string) => `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
    const infoUrl = `${registration.url}/api/info`;
    for (const authorization of [undefined, basic("opencode", "wrong"), basic("other", registration.password)]) {
      const headers = authorization === undefined ? undefined : { authorization };
      const denied = await fetch(infoUrl, { headers, signal: AbortSignal.timeout(1000) });
      expect(denied.status).toBe(401);
      expect(await denied.json()).toMatchObject({ _tag: "UnauthorizedError" });
    }

    const headers = { authorization: basic("opencode", registration.password) };
    const info = await fetch(infoUrl, { headers, signal: AbortSignal.timeout(1000) });
    expect(info.status).toBe(200);
    expect(await info.json()).toMatchObject({ version: registration.version, pid: registration.pid, urls: [registration.url] });

    const unsupported = await fetch(`${registration.url}/api/info`, {
      method: "POST", headers, signal: AbortSignal.timeout(1000),
    });
    expect(unsupported.status).toBe(501);
    expect(unsupported.headers.get("content-type")).toContain("application/json");
    expect(await unsupported.json()).toEqual({ message: "Not implemented" });

    const stream = await fetch(`${registration.url}/api/event`, { headers, signal: AbortSignal.timeout(1000) });
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toBe("text/event-stream");
    const reader = stream.body?.pipeThrough(new TextDecoderStream()).getReader();
    if (!reader) throw new Error("Missing SSE body");
    try {
      let text = "";
      while (!text.includes("\n\n")) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error("SSE closed before the handshake");
        text += chunk.value;
      }
      const frame = text.slice(0, text.indexOf("\n\n"));
      expect(frame).toStartWith("data: ");
      expect(JSON.parse(frame.slice(6))).toEqual({
        id: expect.stringMatching(/^evt_/),
        created: expect.any(Number),
        type: "server.connected",
        data: {},
      });
    } finally {
      await reader.cancel();
    }
  } finally {
    service.kill();
    await service.exited;
    await rm(state, { recursive: true, force: true });
  }
});

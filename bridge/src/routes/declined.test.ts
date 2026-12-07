import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { resolve } from "node:path";
import { startBridgeServer } from "../server";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

function startTestServer() {
  const server = startBridgeServer({ hostname: "127.0.0.1", port: 0, version: "test" });
  cleanups.push(() => server.stop(true));
  return server.url.origin;
}

describe("declined routes", () => {
  test("answers empty shapes in recorded envelopes and echoes location[directory]", async () => {
    const base = startTestServer();
    const errorSpy = spyOn(console, "error");
    cleanups.push(() => errorSpy.mockRestore());

    const dir = resolve("/tmp/daisy-bloom-declined-test");
    const loc = `location%5Bdirectory%5D=${encodeURIComponent(dir)}`;

    const flag = await fetch(`${base}/api/experimental/flag?${loc}`);
    expect(flag.status).toBe(200);
    expect(await flag.json()).toEqual({ location: { directory: dir }, data: { full_codemode: false } });

    const defaultFlag = await fetch(`${base}/api/experimental/flag`);
    expect(defaultFlag.status).toBe(200);
    expect(await defaultFlag.json()).toEqual({
      location: { directory: process.cwd() },
      data: { full_codemode: false },
    });

    const usage = await fetch(`${base}/api/experimental/usage/limits?${loc}`);
    expect(usage.status).toBe(200);
    expect(await usage.json()).toEqual({ location: { directory: dir }, data: null });

    const plugin = await fetch(`${base}/api/plugin?${loc}`);
    expect(plugin.status).toBe(200);
    expect(await plugin.json()).toEqual({ location: { directory: dir }, data: [] });

    expect(errorSpy).not.toHaveBeenCalled();
  });

  test("declines unsupported experimental endpoints with untagged 501 JSON", async () => {
    const base = startTestServer();
    const errorSpy = spyOn(console, "error");
    cleanups.push(() => errorSpy.mockRestore());

    const paths = [
      "/api/experimental/client-mcp?location%5Bdirectory%5D=%2Ftmp&name=rune",
      "/api/experimental/automation",
      "/api/experimental/job?sessionID=ses_123&status=running&descendants=true",
    ];

    for (const path of paths) {
      const res = await fetch(`${base}${path}`);
      expect(res.status).toBe(501);
      expect(res.headers.get("content-type")).toContain("application/json");
      const body = (await res.json()) as Record<string, unknown>;
      expect(typeof body.message).toBe("string");
      expect("_tag" in body).toBe(false);
    }

    expect(errorSpy).not.toHaveBeenCalled();
  });

  test("answers opencode.goal/get with null output and declines other plugins' RPCs with rpc.not_found", async () => {
    const base = startTestServer();
    const errorSpy = spyOn(console, "error");
    cleanups.push(() => errorSpy.mockRestore());

    const goal = await fetch(`${base}/api/rpc/opencode.goal/get?location%5Bdirectory%5D=%2Ftmp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: { sessionID: "ses_123" } }),
    });
    expect(goal.status).toBe(200);
    expect(await goal.json()).toEqual({ output: null });

    const notFoundCases = [
      ["opencode.goal", "set", { input: {} }],
      ["custom.plugin", "ping", { input: {} }],
    ] as const;

    for (const [rpcID, method, payload] of notFoundCases) {
      const res = await fetch(`${base}/api/rpc/${rpcID}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      expect(res.status).toBe(400);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(await res.json()).toEqual({
        _tag: "RpcError",
        type: "rpc.not_found",
        message: `RPC not found: ${rpcID}`,
      });
    }

    expect(errorSpy).not.toHaveBeenCalled();
  });
});

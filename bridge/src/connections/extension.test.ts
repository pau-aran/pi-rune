import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createBridgeSpawnOptions, resolveConnectionsExtension } from "../pi/rune-env";
import daisyBloomConnections from "./extension";
import { createConnections } from "./routes";
import type { Catalog } from "./types";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

type Tool = { name: string; execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }>; isError: boolean }> };

test("platform_push waits for the bridge to ask the person and reports the outcome", async () => {
  const root = await mkdtemp(join(tmpdir(), "daisy-bloom-connections-ext-"));
  await mkdir(join(root, "state"), { recursive: true });
  await writeFile(join(root, "state", "connections.json"), JSON.stringify({ connections: [{ id: "pg", platform: "postgres", env: "prod" }] }));
  const catalog: Catalog = {
    postgres: { label: "Postgres", fields: [], dryRun: false, driver: { kind: "ts", load: async () => ({ run: async () => ({ ok: true, data: "written" }) }) } },
  };
  const questions: string[] = [];
  let approve = false;
  const connections = createConnections(join(root, "state"), () => ({ signal: new AbortController().signal, ask: async (prompt) => (questions.push(`${prompt.title}\n${prompt.message}`), approve) }), catalog);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      const route = connections.routes.find(({ method, pattern }) => method === request.method && pattern.test(new URL(request.url)));
      return route ? route.handle(request, server as never) : new Response("no", { status: 404 });
    },
  });
  const saved = { ...process.env };
  Object.assign(process.env, { DAISY_BLOOM_URL: server.url.origin, DAISY_BLOOM_SESSION_ID: "ses_ext", ...connections.agentEnv("ses_ext") });
  cleanups.push(() => rm(root, { recursive: true, force: true }), () => server.stop(true), () => {
    for (const key of ["DAISY_BLOOM_URL", "DAISY_BLOOM_SESSION_ID", "DAISY_BLOOM_CONNECTIONS_TOKEN"]) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  const tools = new Map<string, Tool>();
  let active: string[] = ["read"];
  let beforeStart: ((event: unknown, ctx: unknown) => Promise<void>) | undefined;
  daisyBloomConnections({
    registerTool: (tool: Tool) => tools.set(tool.name, tool),
    on: (name: string, handler: typeof beforeStart) => {
      if (name === "before_agent_start") beforeStart = handler;
    },
    getActiveTools: () => active,
    setActiveTools: (next: string[]) => { active = next; },
  } as unknown as ExtensionAPI);
  expect([...tools.keys()]).toEqual(["connections_list", "platform_inspect", "platform_pull", "platform_push"]);
  expect(process.env.DAISY_BLOOM_CONNECTIONS_TOKEN).toBeUndefined();

  await beforeStart!({}, { cwd: root });
  expect(active).toEqual(["read", "connections_list", "platform_inspect", "platform_pull", "platform_push"]);

  const push = tools.get("platform_push")!;
  const declined = await push.execute("call_1", { connection: "pg", action: "sql", payload: "DELETE FROM t" }, undefined, undefined, { cwd: root });
  expect(declined.isError).toBe(true);
  expect(declined.content[0]!.text).toContain("declined");
  expect(questions[0]).toContain("DELETE FROM t");
  approve = true;
  const approved = await push.execute("call_2", { connection: "pg", action: "sql", payload: "DELETE FROM t" }, undefined, undefined, { cwd: root });
  expect(approved).toMatchObject({ isError: false, content: [{ text: "written" }] });
});

test("createBridgeSpawnOptions passes the connections extension and token", () => {
  const spawn = createBridgeSpawnOptions({ endpoint: {}, connectionsEnv: (sessionID) => ({ DAISY_BLOOM_CONNECTIONS_TOKEN: `token-${sessionID}` }) });
  const options = spawn!("ses_1", process.cwd());
  expect(options?.args).toContain(resolveConnectionsExtension()!);
  expect(options?.env?.DAISY_BLOOM_CONNECTIONS_TOKEN).toBe("token-ses_1");
});

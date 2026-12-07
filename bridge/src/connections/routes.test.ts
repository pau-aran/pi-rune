import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditFile } from "./policy";
import type { PushOutcome } from "./policy";
import { createConnections } from "./routes";
import type { Approval } from "../translate/extension-ui";
import type { Catalog } from "./types";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

const catalog: Catalog = {
  postgres: {
    label: "Postgres",
    fields: [],
    dryRun: true,
    driver: { kind: "ts", load: async () => ({ run: async (request) => ({ ok: true, data: request.op === "push" ? (request.args.dry_run ? "plan" : "written") : request.args }) }) },
  },
};

async function start(answer = false) {
  const root = await mkdtemp(join(tmpdir(), "daisy-bloom-connections-test-"));
  const state = join(root, "state");
  const cwd = join(root, "repo");
  await mkdir(join(cwd, ".daisy-bloom"), { recursive: true });
  await mkdir(state, { recursive: true });
  await writeFile(join(state, "connections.json"), JSON.stringify({ connections: [
    { id: "pg", platform: "postgres", env: "prod", config: { host: "db" } },
  ] }));
  await writeFile(join(cwd, ".daisy-bloom", "connections.json"), JSON.stringify({ connections: [
    { id: "ro", platform: "postgres", policy: "full" },
  ] }));
  const asked: Array<Parameters<Approval["ask"]>[0]> = [];
  const connections = createConnections(state, () => ({ signal: new AbortController().signal, ask: async (prompt) => (asked.push(prompt), answer) }), catalog);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      const url = new URL(request.url);
      const route = connections.routes.find(({ method, pattern }) => method === request.method && pattern.test(url));
      return route ? route.handle(request, server as never) : new Response("no", { status: 404 });
    },
  });
  cleanups.push(() => rm(root, { recursive: true, force: true }), () => server.stop(true), () => connections.close());
  const sessionID = "ses_connections_test";
  const headers = { authorization: `Bearer ${connections.agentEnv(sessionID).DAISY_BLOOM_CONNECTIONS_TOKEN}`, "x-daisy-bloom-session": sessionID };
  const post = async <T>(path: string, body: unknown, as = headers) => {
    const response = await fetch(`${server.url.origin}/daisy-bloom/connections/${path}`, { method: "POST", headers: as, body: JSON.stringify(body) });
    return { status: response.status, body: (await response.json()) as T };
  };
  return { state, cwd, post, connections, asked };
}

test("agent routes need the session's token", async () => {
  const { cwd, post, connections } = await start();
  const forged = { authorization: `Bearer ${connections.agentEnv("ses_other").DAISY_BLOOM_CONNECTIONS_TOKEN}`, "x-daisy-bloom-session": "ses_connections_test" };
  expect((await post("list", { cwd }, forged)).status).toBe(401);
  expect(connections.isAgentRequest(new URL("http://x/daisy-bloom/connections/list"))).toBe(true);
});

test("list shows connections without their config; run reaches the driver", async () => {
  const { cwd, post } = await start();
  const listed = await post<{ connections: unknown[] }>("list", { cwd });
  expect(listed.body.connections).toEqual([
    { id: "pg", platform: "postgres", env: "prod", policy: "confirm-writes", capabilities: ["test", "inspect", "pull", "push", "dry_run"] },
    { id: "ro", platform: "postgres", env: "dev", policy: "read-only", policy_note: expect.stringContaining("only in the workspace"), capabilities: ["test", "inspect", "pull", "dry_run"] },
  ]);
  expect((await post("run", { cwd, connection: "ro", op: "inspect", args: { target: "public" } })).body).toEqual({
    ok: true, policy_note: expect.stringContaining("only in the workspace"), data: { target: "public" },
  });
  expect((await post<{ ok: boolean }>("run", { cwd, connection: "nope", op: "pull" })).body.ok).toBe(false);
});

test("a confirm-writes push asks the person, then runs what was shown once approved", async () => {
  const { state, cwd, post, asked, connections } = await start(true);
  const done = await post<PushOutcome>("push", { cwd, connection: "pg", action: "sql", payload: "DELETE FROM t" });
  expect(done.body).toEqual({ type: "done", result: { ok: true, data: "written" } });
  expect(asked[0]!.title).toContain("[prod]");
  expect(asked[0]!.message).toContain("DELETE FROM t");
  expect(asked[0]!.message).toContain("plan");
  expect(await readFile(auditFile(state), "utf8")).toContain('"connection":"pg"');
  expect(connections.routes.map(({ pattern }) => pattern.pathname)).not.toContain("/daisy-bloom/connections/confirm");
});

test("a declined push writes nothing; read-only denies without asking", async () => {
  const { state, cwd, post, asked } = await start(false);
  expect((await post<PushOutcome>("push", { cwd, connection: "pg", action: "sql", payload: "DELETE FROM t" })).body).toEqual({ type: "declined" });
  expect((await post<PushOutcome>("push", { cwd, connection: "ro", action: "sql", payload: "x" })).body.type).toBe("denied");
  expect(asked).toHaveLength(1);
  expect(await Bun.file(auditFile(state)).exists()).toBe(false);
});

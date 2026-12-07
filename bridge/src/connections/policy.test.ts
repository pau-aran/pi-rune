import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditFile, gatedPush, stepGate, type GateState, type PushRequest } from "./policy";
import type { Catalog, Connection, DriverRequest, Policy } from "./types";

function request(policy: Policy, options: { dryRun?: boolean; dryRunSupported?: boolean } = {}): PushRequest {
  const connection: Connection = { id: "pg", platform: "postgres", env: "dev", policy, config: {} };
  return { connection, action: "sql", payload: "DROP TABLE t", dryRun: options.dryRun ?? false, dryRunSupported: options.dryRunSupported ?? true };
}

const IDLE: GateState = { phase: "idle" };

describe("stepGate", () => {
  test("read-only denies a push before any driver runs", () => {
    const { state, effects } = stepGate(IDLE, { type: "requested", request: request("read-only") });
    expect(state).toMatchObject({ phase: "finished", outcome: { type: "denied" } });
    expect(effects).toEqual([]);
  });

  test("full executes directly and audits the result", () => {
    const started = stepGate(IDLE, { type: "requested", request: request("full") });
    expect(started.effects).toEqual([{ type: "execute" }]);
    const result = { ok: true as const, data: { rows: 1 } };
    const done = stepGate(started.state, { type: "execute.finished", result });
    expect(done.state).toEqual({ phase: "finished", outcome: { type: "done", result } });
    expect(done.effects).toEqual([{ type: "audit", result }]);
  });

  test("confirm-writes previews with the dry run, then asks", () => {
    const started = stepGate(IDLE, { type: "requested", request: request("confirm-writes") });
    expect(started.effects).toEqual([{ type: "dry-run" }]);
    const previewed = stepGate(started.state, { type: "dry-run.finished", result: { ok: true, data: "Seq Scan" } });
    expect(previewed.state.phase).toBe("confirming");
    expect(previewed.effects).toEqual([{ type: "confirm", preview: "Seq Scan" }]);
    const declined = stepGate(previewed.state, { type: "confirm.answered", approved: false });
    expect(declined.state).toEqual({ phase: "finished", outcome: { type: "declined" } });
  });

  test("confirm-writes asks at once when the driver has no dry run", () => {
    const started = stepGate(IDLE, { type: "requested", request: request("confirm-writes", { dryRunSupported: false }) });
    expect(started.effects).toEqual([{ type: "confirm" }]);
    expect(stepGate(started.state, { type: "confirm.answered", approved: true }).effects).toEqual([{ type: "execute" }]);
  });

  test("a failed dry run finishes without asking", () => {
    const started = stepGate(IDLE, { type: "requested", request: request("confirm-writes") });
    const failed = stepGate(started.state, { type: "dry-run.finished", result: { ok: false, error: "syntax error" } });
    expect(failed.state).toEqual({ phase: "finished", outcome: { type: "done", result: { ok: false, error: "syntax error" } } });
    expect(failed.effects).toEqual([]);
  });

  test("a dry_run request only previews when push is allowed", () => {
    expect(stepGate(IDLE, { type: "requested", request: request("read-only", { dryRun: true }) }).effects).toEqual([]);
    const started = stepGate(IDLE, { type: "requested", request: request("full", { dryRun: true }) });
    expect(started.effects).toEqual([{ type: "dry-run" }]);
    const done = stepGate(started.state, { type: "dry-run.finished", result: { ok: true, data: "plan" } });
    expect(done.state).toMatchObject({ phase: "finished", outcome: { type: "done" } });
    expect(stepGate(IDLE, { type: "requested", request: request("full", { dryRun: true, dryRunSupported: false }) }).state)
      .toMatchObject({ phase: "finished", outcome: { type: "denied" } });
  });

  test("events that do not belong to the phase change nothing", () => {
    const state: GateState = { phase: "confirming", request: request("confirm-writes") };
    expect(stepGate(state, { type: "execute.finished", result: { ok: true, data: null } })).toEqual({ state, effects: [] });
  });
});

describe("gatedPush", () => {
  test("runs the dry run, asks with the exact payload, executes and writes a redacted audit record", async () => {
    const state = await mkdtemp(join(tmpdir(), "daisy-bloom-policy-test-"));
    try {
      const calls: DriverRequest[] = [];
      const catalog: Catalog = {
        postgres: { label: "Postgres", fields: [], dryRun: true, driver: { kind: "ts", load: async () => ({ run: async (request) => (calls.push(request), { ok: true, data: request.args.dry_run ? "plan" : "1 row" }) }) } },
      };
      const connection: Connection = { id: "pg", platform: "postgres", env: "prod", policy: "confirm-writes", config: {} };
      const prompts: string[] = [];
      const outcome = await gatedPush(connection, { action: "sql", payload: { sql: "UPDATE t SET a = 1", password: "hunter2" }, dryRun: false }, {
        cwd: state, env: {}, stateDirectory: state, catalog, sessionID: "ses_1",
        confirm: async (prompt) => (prompts.push(`${prompt.title}\n${prompt.message}`), true),
      });
      expect(outcome).toEqual({ type: "done", result: { ok: true, data: "1 row" } });
      expect(calls.map((call) => call.args.dry_run)).toEqual([true, false]);
      expect(prompts[0]).toContain("[prod]");
      expect(prompts[0]).toContain("UPDATE t SET a = 1");
      expect(prompts[0]).toContain("plan");
      const audit = (await readFile(auditFile(state), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ session: "ses_1", connection: "pg", env: "prod", action: "sql", ok: true });
      expect(JSON.stringify(audit)).not.toContain("UPDATE t SET a = 1");
      expect(JSON.stringify(audit)).not.toContain("hunter2");
    } finally {
      await rm(state, { recursive: true, force: true });
    }
  });
});

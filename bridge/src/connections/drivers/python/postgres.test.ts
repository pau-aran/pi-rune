import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gatedPush } from "../../policy";
import { runDriver } from "../../runner";
import type { Connection } from "../../types";

// Runs against a real Postgres through uv when DAISY_BLOOM_TEST_POSTGRES_URL names one, e.g.
// `docker run -d -e POSTGRES_PASSWORD=pw -p 55432:5432 postgres:16-alpine` and
// DAISY_BLOOM_TEST_POSTGRES_URL=postgresql+psycopg://postgres:pw@127.0.0.1:55432/postgres
const url = process.env.DAISY_BLOOM_TEST_POSTGRES_URL ?? process.env.PI_RUNE_TEST_POSTGRES_URL;

test.skipIf(!url || !Bun.which("uv"))("postgres: test, inspect, pull with spill, and a gated push", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "daisy-bloom-postgres-"));
  const table = `daisy_bloom_test_${process.pid}`;
  const connection: Connection = { id: "pg", platform: "postgres", env: "dev", policy: "confirm-writes", config: { sqlalchemy_uri: url } };
  const context = { cwd, env: process.env, stateDirectory: join(cwd, "state") };
  const push = (sql: string, approve: boolean, dryRun = false) =>
    gatedPush(connection, { action: "sql", payload: sql, dryRun }, { ...context, sessionID: "test", confirm: async () => approve });
  try {
    expect(await runDriver(connection, "test", {}, context)).toMatchObject({ ok: true, data: { connected: true, dialect: "postgresql" } });
    const create = `CREATE TABLE ${table} (id int PRIMARY KEY, name text); INSERT INTO ${table} SELECT g, 'n' || g FROM generate_series(1, 200) g`;
    expect(await push(create, false)).toEqual({ type: "declined" });
    expect(await push(create, true)).toMatchObject({ type: "done", result: { ok: true } });
    expect(await runDriver(connection, "inspect", { target: table }, context)).toMatchObject({ ok: true, data: { kind: "table", primary_key: { constrained_columns: ["id"] } } });
    expect(await runDriver(connection, "pull", { query: `SELECT * FROM ${table} WHERE name LIKE 'n1%' ORDER BY id`, limit: 2 }, context))
      .toEqual({ ok: true, data: { columns: ["id", "name"], row_count: 2, truncated: true, rows: [[1, "n1"], [10, "n10"]] } });
    const spilled = await runDriver(connection, "pull", { resource: table }, context);
    expect(spilled.ok && spilled.data).toMatchObject({ row_count: 200, file: expect.stringMatching(/^\.daisy-bloom[\\/]data[\\/]pg-.*\.parquet$/) });
    expect(await runDriver(connection, "pull", { query: `DELETE FROM ${table}` }, context)).toMatchObject({ ok: false });
    const preview = await push(`UPDATE ${table} SET name = 'x'`, false, true);
    expect(preview).toMatchObject({ type: "done", result: { ok: true, data: { dry_run: true, statements: [{ plan: expect.stringContaining("Update") }] } } });
  } finally {
    await gatedPush({ ...connection, policy: "full" }, { action: "sql", payload: `DROP TABLE IF EXISTS ${table}`, dryRun: false }, { ...context, sessionID: "test", confirm: async () => true });
    await rm(cwd, { recursive: true, force: true });
  }
}, 120_000);

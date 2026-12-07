import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gatedPush } from "../../policy";
import { runDriver } from "../../runner";
import type { Connection } from "../../types";

// Runs a small dbt-postgres project when DAISY_BLOOM_TEST_DBT_BIN names a dbt with the postgres
// adapter (e.g. `uv venv dbt && VIRTUAL_ENV=dbt uv pip install dbt-postgres`, then dbt/bin/dbt)
// and DAISY_BLOOM_TEST_POSTGRES_URL names a Postgres (see postgres.test.ts).
const dbtBin = process.env.DAISY_BLOOM_TEST_DBT_BIN ?? process.env.PI_RUNE_TEST_DBT_BIN;
const url = process.env.DAISY_BLOOM_TEST_POSTGRES_URL ?? process.env.PI_RUNE_TEST_POSTGRES_URL;

test.skipIf(!dbtBin || !url || !Bun.which("uv"))("dbt: debug, inspect, compiled SQL, run results and gated builds", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "daisy-bloom-dbt-"));
  const postgres = new URL(url!.replace(/^[^:]+:/, "http:"));
  const schema = `daisy_bloom_dbt_${process.pid}`;
  const project = join(cwd, "shop");
  await mkdir(join(project, "models"), { recursive: true });
  await mkdir(join(project, "seeds"), { recursive: true });
  await writeFile(join(project, "dbt_project.yml"), "name: shop\nversion: '1.0'\nprofile: shop\n");
  await writeFile(join(project, "seeds", "customers.csv"), "id,name\n1,a\n2,b\n");
  await writeFile(join(project, "models", "stg_customers.sql"), "select id, upper(name) as name from {{ ref('customers') }}\n");
  await writeFile(
    join(project, "models", "schema.yml"),
    "version: 2\nmodels:\n  - name: stg_customers\n    description: Customers, cleaned.\n    columns:\n      - name: id\n        data_tests: [unique, not_null]\n",
  );
  const profile = {
    type: "postgres", host: postgres.hostname, port: Number(postgres.port || 5432), user: decodeURIComponent(postgres.username),
    password: "{{ env_var('DAISY_BLOOM_TEST_DBT_PASSWORD') }}", dbname: postgres.pathname.slice(1) || "postgres", schema, threads: 1,
  };
  await writeFile(join(cwd, "profiles.yml"), JSON.stringify({ shop: { target: "dev", outputs: { dev: profile } } }));
  const connection: Connection = { id: "shop", platform: "dbt", env: "dev", policy: "confirm-writes", config: { project_dir: "shop", profiles_dir: ".", dbt_bin: dbtBin } };
  const context = { cwd, env: { ...process.env, DAISY_BLOOM_TEST_DBT_PASSWORD: decodeURIComponent(postgres.password) }, stateDirectory: join(cwd, "state") };
  const prompts: string[] = [];
  const push = (action: string, payload: unknown, approve = true) =>
    gatedPush(connection, { action, payload, dryRun: false }, { ...context, sessionID: "test", confirm: async (prompt) => (prompts.push(prompt.message), approve) });
  try {
    expect(await runDriver(connection, "test", {}, context)).toMatchObject({ ok: true, data: { connected: true } });
    expect(await runDriver(connection, "inspect", {}, context)).toMatchObject({
      ok: true,
      data: { project: "shop", counts: { model: 1, seed: 1, test: 2 }, models: [{ name: "stg_customers", materialized: "view" }] },
    });
    expect(await runDriver(connection, "inspect", { target: "stg_customers" }, context)).toMatchObject({
      ok: true,
      data: { unique_id: "model.shop.stg_customers", relation: `postgres.${schema}.stg_customers`, depends_on: ["seed.shop.customers"], tests: [expect.any(String), expect.any(String)] },
    });
    expect(await push("dbt_build", "customers+", false)).toEqual({ type: "declined" });
    expect(prompts[0]).toContain("seed.shop.customers");
    const built = await push("build", { select: "customers+" });
    expect(built).toMatchObject({ type: "done", result: { ok: true, data: { command: "dbt build --select customers+", statuses: { success: 2, pass: 2 } } } });
    expect(await runDriver(connection, "pull", { resource: "run_results" }, context)).toMatchObject({ ok: true, data: { command: "build", results: expect.any(Array) } });
    expect(await runDriver(connection, "pull", { resource: "stg_customers" }, context))
      .toMatchObject({ ok: true, data: { compiled_code: expect.stringContaining(`"${schema}"."customers"`) } });
    expect(await push("deploy", "x")).toMatchObject({ type: "done", result: { ok: false } });
    expect(await push("run", "--target prod")).toMatchObject({ type: "done", result: { ok: false, error: "payload.select holds selectors, not dbt flags" } });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, 300_000);

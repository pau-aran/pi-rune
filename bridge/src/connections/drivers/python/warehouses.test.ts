import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { runDriver } from "../../runner";
import type { Connection } from "../../types";

// The cloud warehouse drivers load through uv and refuse bad config and requests before they
// reach the network (no credentials needed). Set DAISY_BLOOM_TEST_WAREHOUSE_DRIVERS=1 to run: the first
// run downloads each platform's libraries.
const enabled = (process.env.DAISY_BLOOM_TEST_WAREHOUSE_DRIVERS ?? process.env.PI_RUNE_TEST_WAREHOUSE_DRIVERS) === "1" && Bun.which("uv");

const context = { cwd: tmpdir(), env: process.env };
const connection = (platform: Connection["platform"], config: Record<string, unknown>): Connection => ({ id: platform, platform, env: "dev", policy: "full", config });

test.skipIf(!enabled)("snowflake: auth config is checked before connecting", async () => {
  expect(await runDriver(connection("snowflake", { account_id: "xy", authentication_type: "DEFAULT_AUTHENTICATOR" }), "test", {}, context))
    .toEqual({ ok: false, error: "DEFAULT_AUTHENTICATOR needs config.password" });
  expect(await runDriver(connection("snowflake", { account_id: "xy", authentication_type: "KEY_PAIR_AUTHENTICATOR" }), "test", {}, context))
    .toEqual({ ok: false, error: "KEY_PAIR_AUTHENTICATOR needs config.private_key_path or config.private_key" });
  expect(await runDriver(connection("snowflake", { account_id: "xy" }), "pull", { query: "DELETE FROM t" }, context))
    .toMatchObject({ ok: false, error: expect.stringContaining("DELETE goes through push") });
}, 600_000);

test.skipIf(!enabled)("bigquery: targets and pulls are checked before calling Google", async () => {
  expect(await runDriver(connection("bigquery", {}), "inspect", { target: "a.b.c.d" }, context))
    .toEqual({ ok: false, error: "target is a dataset, dataset.table or project.dataset.table" });
  expect(await runDriver(connection("bigquery", {}), "pull", { query: "DROP TABLE d.t" }, context))
    .toMatchObject({ ok: false, error: expect.stringContaining("DROP goes through push") });
}, 600_000);

test.skipIf(!enabled)("databricks: push actions and run_job payloads are checked before signing in", async () => {
  const databricks = connection("databricks", { workspace_url: "https://example.invalid" });
  expect(await runDriver(databricks, "push", { action: "drop", dry_run: true }, context))
    .toEqual({ ok: false, error: `databricks push supports the actions "sql" and "run_job" (got 'drop')` });
  expect(await runDriver(databricks, "push", { action: "run_job", payload: { x: 1 }, dry_run: true }, context))
    .toEqual({ ok: false, error: `push "run_job" needs { "job_id": ..., "job_parameters"?: {...} } as payload` });
}, 600_000);

import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { runDriver, runProcess } from "./runner";
import type { Catalog, Connection, DriverRequest } from "./types";

const connection: Connection = { id: "af", platform: "airflow", env: "dev", policy: "full", config: { base_url: "${AIRFLOW_URL}" } };

function catalogWith(run: (request: DriverRequest) => unknown): Catalog {
  return {
    airflow: {
      label: "Airflow",
      fields: [{ name: "base_url", required: true }],
      dryRun: false,
      driver: { kind: "ts", load: async () => ({ run: async (request) => ({ ok: true, data: run(request) }) }) },
    },
  };
}

test("a TypeScript driver gets the envelope with ${VAR}s expanded", async () => {
  const seen: DriverRequest[] = [];
  const result = await runDriver(connection, "inspect", { target: "dags" }, {
    cwd: tmpdir(), env: { AIRFLOW_URL: "http://airflow" }, catalog: catalogWith((request) => (seen.push(request), "ok")),
  });
  expect(result).toEqual({ ok: true, data: "ok" });
  expect(seen).toEqual([{ op: "inspect", connection: "af", config: { base_url: "http://airflow" }, args: { target: "dags" } }]);
});

test("unset variables, missing fields and missing drivers fail before the driver runs", async () => {
  const catalog = catalogWith(() => {
    throw new Error("must not run");
  });
  const unset = await runDriver(connection, "test", {}, { cwd: tmpdir(), env: {}, catalog });
  expect(unset).toEqual({ ok: false, error: "af: environment variables not set: AIRFLOW_URL" });
  const empty = await runDriver({ ...connection, config: {} }, "test", {}, { cwd: tmpdir(), env: {}, catalog });
  expect(empty).toEqual({ ok: false, error: "af: Missing config.base_url" });
  const none = await runDriver({ ...connection, platform: "mcp" }, "test", {}, { cwd: tmpdir(), env: {}, catalog });
  expect(none).toEqual({ ok: false, error: "Daisy Bloom has no mcp driver yet." });
});

test("a driver process answers on its last stdout line; anything else reports its output", async () => {
  const echo = `const request = JSON.parse(await Bun.stdin.text()); console.log("library noise"); console.log(JSON.stringify({ ok: true, data: request.op }));`;
  const context = { cwd: tmpdir(), env: process.env };
  expect(await runProcess([process.execPath, "-e", echo], JSON.stringify({ op: "pull", config: {}, args: {} }), context)).toEqual({ ok: true, data: "pull" });
  const crash = await runProcess([process.execPath, "-e", `console.error("Traceback: boom"); process.exit(3)`], "{}", context);
  expect(crash).toEqual({ ok: false, error: "Driver exited with code 3: Traceback: boom" });
  const missing = await runProcess(["daisy-bloom-no-such-binary"], "{}", context);
  expect(missing.ok).toBe(false);
});

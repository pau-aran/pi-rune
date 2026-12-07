import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gatedPush } from "../../policy";
import { runDriver } from "../../runner";
import type { Connection } from "../../types";

// Runs against an S3-compatible server through uv when DAISY_BLOOM_TEST_S3_ENDPOINT names one, e.g.
// `uvx --from 'moto[server]' moto_server -p 59400` and DAISY_BLOOM_TEST_S3_ENDPOINT=http://127.0.0.1:59400
const endpoint = process.env.DAISY_BLOOM_TEST_S3_ENDPOINT ?? process.env.PI_RUNE_TEST_S3_ENDPOINT;

test.skipIf(!endpoint || !Bun.which("uv"))("s3: inspect, pull a CSV sample and a download, and gated pushes", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "daisy-bloom-s3-"));
  const bucket = `daisy-bloom-test-${process.pid}`;
  const config = { aws_endpoint_url: endpoint, aws_region: "us-east-1", aws_access_key_id: "test", aws_secret_access_key: "test", bucket };
  const connection: Connection = { id: "lake", platform: "s3", env: "dev", policy: "confirm-writes", config };
  const context = { cwd, env: process.env, stateDirectory: join(cwd, "state") };
  const prompts: string[] = [];
  const push = (action: string, payload: unknown, approve = true) =>
    gatedPush(connection, { action, payload, dryRun: false }, { ...context, sessionID: "test", confirm: async (prompt) => (prompts.push(prompt.message), approve) });
  // moto answers any bucket; create ours with a plain PUT.
  await fetch(`${endpoint}/${bucket}`, { method: "PUT" });
  try {
    expect(await runDriver(connection, "test", {}, context)).toMatchObject({ ok: true, data: { connected: true } });
    await writeFile(join(cwd, "rows.csv"), "id,name\n1,a\n2,b\n3,c\n");
    expect(await push("put_object", { key: "raw/rows.csv", file: "rows.csv" }, false)).toEqual({ type: "declined" });
    expect(prompts[0]).toContain('"overwrites": false');
    expect(await push("put_object", { key: "raw/rows.csv", file: "rows.csv" })).toMatchObject({ type: "done", result: { ok: true } });
    expect(await push("put_object", { key: "raw/note.txt", content: "hello" })).toMatchObject({ type: "done", result: { ok: true } });
    expect(await push("put_object", { key: "x", file: "../outside" })).toMatchObject({ type: "done", result: { ok: false } });
    expect(await runDriver(connection, "inspect", {}, context)).toMatchObject({ ok: true, data: { prefixes: ["raw/"] } });
    expect(await runDriver(connection, "inspect", { target: `s3://${bucket}/raw` }, context))
      .toMatchObject({ ok: true, data: { objects: [{ key: "raw/note.txt", size: 5 }, { key: "raw/rows.csv" }] } });
    expect(await runDriver(connection, "pull", { resource: "raw/rows.csv", limit: 2 }, context))
      .toEqual({ ok: true, data: { columns: ["id", "name"], row_count: 2, truncated: true, rows: [["1", "a"], ["2", "b"]] } });
    const parquet = await runDriver(connection, "pull", { resource: "raw/rows.csv", output_file: "rows.parquet" }, context);
    expect(parquet).toMatchObject({ ok: true, data: { file: "rows.parquet", row_count: 3 } });
    expect(await push("put_object", { key: "raw/rows.parquet", file: "rows.parquet" })).toMatchObject({ type: "done", result: { ok: true } });
    expect(await runDriver(connection, "inspect", { target: "raw/rows.parquet" }, context))
      .toMatchObject({ ok: true, data: { row_count: 3, columns: [{ name: "id", type: "string" }, { name: "name", type: "string" }] } });
    expect(await runDriver(connection, "pull", { resource: "raw/rows.parquet", limit: 1 }, context))
      .toMatchObject({ ok: true, data: { row_count: 1, rows: [["1", "a"]] } });
    const download = await runDriver(connection, "pull", { resource: "raw/note.txt" }, context);
    expect(download).toMatchObject({ ok: true, data: { size: 5, preview: "hello" } });
    expect(await readFile(join(cwd, (download as { data: { file: string } }).data.file), "utf8")).toBe("hello");
    expect(await push("copy_object", { source: "raw/note.txt", destination: "copy/note.txt" })).toMatchObject({ type: "done", result: { ok: true } });
    expect(await push("delete_object", { key: "raw/missing.txt" })).toMatchObject({ type: "done", result: { ok: false, error: expect.stringContaining("No object") } });
    expect(await push("delete_object", { key: "copy/note.txt" })).toMatchObject({ type: "done", result: { ok: true, data: { deleted: `s3://${bucket}/copy/note.txt` } } });
    expect(await runDriver(connection, "inspect", { target: "copy/" }, context)).toMatchObject({ ok: true, data: { objects: [] } });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, 180_000);

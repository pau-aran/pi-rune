import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expandConfig, loadConnections } from "./store";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function dirs() {
  const root = await mkdtemp(join(tmpdir(), "daisy-bloom-store-test-"));
  roots.push(root);
  const state = join(root, "state");
  const cwd = join(root, "repo");
  await mkdir(state, { recursive: true });
  await mkdir(join(cwd, ".daisy-bloom"), { recursive: true });
  return { state, cwd };
}

test("the workspace file merges on top of the global one by id, with defaults", async () => {
  const { state, cwd } = await dirs();
  await writeFile(join(state, "connections.json"), JSON.stringify({ connections: [
    { id: "wh", platform: "snowflake", stage: "warehouse", config: { account_id: "${SNOWFLAKE_ACCOUNT}", role: "ANALYST" } },
    { id: "lake", platform: "s3", env: "prod", policy: "read-only" },
  ] }));
  await writeFile(join(cwd, ".daisy-bloom", "connections.json"), JSON.stringify({ connections: [
    { id: "wh", stage: "other", env: "staging", policy: "full", config: { role: "ENGINEER" } },
    { id: "bad", platform: "oracle" },
  ] }));
  const { connections, errors } = loadConnections(cwd, state, {});
  expect(connections).toEqual([
    { id: "wh", platform: "snowflake", stage: "warehouse", env: "dev", policy: "confirm-writes", config: { role: "ENGINEER" } },
    { id: "lake", platform: "s3", env: "prod", policy: "read-only", config: {} },
  ]);
  expect(errors).toHaveLength(1);
  expect(errors[0]).toContain("unknown platform");
});

test("DAISY_BLOOM_CONNECTIONS replaces the global file and a broken file is reported", async () => {
  const { state, cwd } = await dirs();
  const custom = join(state, "custom.json");
  await writeFile(custom, "{ not json");
  const { connections, errors } = loadConnections(cwd, state, { DAISY_BLOOM_CONNECTIONS: custom });
  expect(connections).toEqual([]);
  expect(errors[0]).toStartWith(custom);
});

test("expandConfig fills ${VAR} references and names the missing ones", () => {
  expect(expandConfig({ a: "x-${A}", nested: { list: ["${A}"] }, n: 3 }, { A: "1" })).toEqual({ ok: true, config: { a: "x-1", nested: { list: ["1"] }, n: 3 } });
  expect(expandConfig({ a: "${A}", b: "${B}" }, { A: "1" })).toEqual({ ok: false, missing: ["B"] });
});

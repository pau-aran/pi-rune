import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePiCommand } from "../pi/rpc";
import { buildCatalogSnapshot } from "./map";
import { CatalogStore } from "./store";

const emptySnapshot = buildCatalogSnapshot({
  state: { model: undefined, thinkingLevel: "off" },
  models: [],
  commands: [],
});

describe("CatalogStore", () => {
  test("deduplicates concurrent probes, caches within TTL, and refreshes after expiry or invalidation", async () => {
    let clock = 1_000;
    let calls = 0;
    const store = new CatalogStore({
      ttlMs: 10_000,
      now: () => clock,
      probe: async () => {
        calls += 1;
        await Bun.sleep(10);
        return { ...emptySnapshot, commands: [{ name: `call-${calls}` }] };
      },
    });

    const [a, b] = await Promise.all([store.get("/tmp/proj"), store.get("/tmp/proj")]);
    expect(calls).toBe(1);
    expect(a.commands).toEqual([{ name: "call-1" }]);
    expect(b).toBe(a);

    clock += 5_000;
    const c = await store.get("/tmp/proj");
    expect(calls).toBe(1);
    expect(c).toBe(a);

    clock += 6_000;
    const d = await store.get("/tmp/proj");
    expect(calls).toBe(2);
    expect(d.commands).toEqual([{ name: "call-2" }]);

    store.invalidate("/tmp/proj");
    const e = await store.get("/tmp/proj");
    expect(calls).toBe(3);
    expect(e.commands).toEqual([{ name: "call-3" }]);
  });

  test("a read already running at invalidation cannot overwrite the refreshed catalog", async () => {
    const old = Promise.withResolvers<typeof emptySnapshot>();
    const fresh = Promise.withResolvers<typeof emptySnapshot>();
    const probes = [old.promise, fresh.promise];
    const store = new CatalogStore({ probe: () => probes.shift() ?? Promise.reject(new Error("Unexpected third probe")) });
    const oldRead = store.get();
    store.invalidate();
    const freshRead = store.get();

    fresh.resolve({ ...emptySnapshot, commands: [{ name: "fresh" }] });
    old.resolve({ ...emptySnapshot, commands: [{ name: "old" }] });
    expect((await freshRead).commands).toEqual([{ name: "fresh" }]);
    await oldRead;
    expect((await store.get()).commands).toEqual([{ name: "fresh" }]);
  });

  test("does not cache failed probes", async () => {
    let attempt = 0;
    const store = new CatalogStore({
      probe: async () => {
        attempt += 1;
        if (attempt === 1) throw new Error("boom");
        return emptySnapshot;
      },
    });

    await expect(store.get("/tmp/proj")).rejects.toThrow("boom");
    await expect(store.get("/tmp/proj")).resolves.toEqual(emptySnapshot);
    expect(attempt).toBe(2);
  });

  test("discovers custom Pi providers before login and matches `pi --list-models`", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "daisy-bloom-models-"));
    const env = { ...process.env, PI_CODING_AGENT_DIR: cwd };
    const provider = { api: "openai-completions", baseUrl: "http://127.0.0.1:1/v1" };
    try {
      const providers = {
        "rune-ready": { ...provider, apiKey: "fixture-key", models: [{ id: "ready-model" }] },
        "rune-missing": { ...provider, models: [{ id: "missing-model" }] },
        "rune-account": { baseUrl: provider.baseUrl, oauth: "radius" },
      };
      await writeFile(join(cwd, "models.json"), `{\n// Pi accepts comments and trailing commas\n"providers": ${JSON.stringify(providers)},\n}`);
      const resolved = resolvePiCommand(process.env.DAISY_BLOOM_PI_BIN ?? "pi", cwd, env, ["--offline", "--list-models"]);
      const cli = Bun.spawn([resolved.command, ...resolved.args], { cwd, env, stdout: "pipe", stderr: "ignore" });
      const [stdout, exitCode, snapshot] = await Promise.all([
        new Response(cli.stdout).text(),
        cli.exited,
        new CatalogStore({ rpc: { env, args: ["--offline"] } }).get(cwd),
      ]);
      expect(exitCode).toBe(0);
      const lines = stdout.split(/\r?\n/).filter(line => line.trim());
      const headerIndex = lines.findIndex(line => /^provider\s+model\b/i.test(line));
      expect(headerIndex).toBeGreaterThanOrEqual(0);
      const models = lines.slice(headerIndex + 1).map(line => line.trim().split(/\s{2,}/).slice(0, 2).join("/"));
      expect(models).toContain("rune-ready/ready-model");
      expect(snapshot.models.map(model => `${model.providerID}/${model.id}`).sort()).toEqual(models.sort());
      expect(snapshot.integrations.find(row => row.id === "rune-missing")).toMatchObject({ connections: [] });
      expect(snapshot.integrations.find(row => row.id === "rune-account")?.methods).toContainEqual(
        expect.objectContaining({ type: "oauth" }),
      );
      expect(snapshot.integrations.find(row => row.id === "anthropic")?.methods).toContainEqual({ type: "key" });
    } finally {
      await rm(cwd, { force: true, recursive: true });
    }
  }, 30_000);
});

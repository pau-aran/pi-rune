import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createBridgeSpawnOptions, resolveHostExtension } from "./rune-env";
import daisyBloomHost from "./rune-extension";
import { PiProcessPool } from "./index";

describe("daisy-bloom host extension", () => {
  test("populates the daisy_bloom prompt section without overriding systemPrompt", () => {
    let handler: ((event: Record<string, unknown>) => unknown) | undefined;
    const fakePi = {
      on(event: string, fn: (event: Record<string, unknown>) => unknown) {
        if (event === "before_agent_start") handler = fn;
      },
    } as unknown as ExtensionAPI;

    daisyBloomHost(fakePi);
    expect(handler).toBeDefined();

    const sections: Record<string, string> = {};
    const result = handler!({
      type: "before_agent_start",
      systemPrompt: "base prompt",
      systemPromptOptions: { sections },
    });

    expect(result).toBeUndefined();
    expect(sections.daisy_bloom).toContain("```mermaid");
    expect(sections.daisy_bloom).toContain("flowchart/graph");
  });

  test("falls back to appending <daisy_bloom> once when systemPromptOptions is absent", () => {
    let handler: ((event: Record<string, unknown>) => unknown) | undefined;
    const fakePi = {
      on(event: string, fn: (event: Record<string, unknown>) => unknown) {
        if (event === "before_agent_start") handler = fn;
      },
    } as unknown as ExtensionAPI;

    daisyBloomHost(fakePi);

    const first = handler!({ type: "before_agent_start", systemPrompt: "base prompt" }) as { systemPrompt?: string };
    expect(first.systemPrompt).toContain("<daisy_bloom>");
    expect(first.systemPrompt).toContain("```mermaid");

    const second = handler!({ type: "before_agent_start", systemPrompt: first.systemPrompt });
    expect(second).toBeUndefined();
  });

  test("createBridgeSpawnOptions injects the host extension into spawned Pi args", () => {
    const hostExtension = resolveHostExtension();
    expect(hostExtension).toBeDefined();
    const spawn = createBridgeSpawnOptions({ endpoint: {} });
    const opts = spawn!("ses_1", process.cwd());
    const idx = opts?.args?.indexOf("--extension") ?? -1;
    expect(idx).toBeGreaterThan(-1);
    expect(opts?.args?.[idx + 1]).toBe(hostExtension);
  });

  test("real Pi loads daisy-bloom-extension and renders <daisy_bloom> alongside APPEND_SYSTEM.md", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "daisy-bloom-host-ext-"));
    const agentDir = join(cwd, "agent");
    const capturePath = join(cwd, "captured-prompt.txt");
    const probeExt = join(cwd, "probe.ts");
    const hostExt = resolveHostExtension()!;

    await Bun.write(join(agentDir, "APPEND_SYSTEM.md"), "USER_APPEND_MARKER");
    await writeFile(probeExt, `
      import { writeFileSync } from "node:fs";
      export default (pi) => {
        pi.registerProvider("host-fixture", {
          api: "openai-completions", baseUrl: "http://127.0.0.1:1", apiKey: "fixture",
          models: [{ id: "fixture", name: "Fixture", reasoning: false, input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 }],
        });
        pi.on("before_agent_start", (event) => {
          writeFileSync(${JSON.stringify(capturePath)}, event.systemPrompt, "utf8");
        });
        pi.on("agent_start", (_, ctx) => { ctx.abort(); });
      };
    `);

    const pool = new PiProcessPool({
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
      sessionDir: cwd,
      maxProcesses: 1,
      args: ["--offline", "--no-extensions", "-e", hostExt, "-e", probeExt, "--provider", "host-fixture", "--model", "fixture"],
    });
    try {
      const session = await pool.acquire("ses_prompt", cwd);
      const settled = Promise.withResolvers<void>();
      session.onEvent((event) => {
        if (event.type === "agent_settled") settled.resolve();
      });
      const res = await session.request({ type: "prompt", message: "draw a diagram of how it works please" });
      expect(res.data.disposition).toBe("started");
      await settled.promise;

      const rendered = await readFile(capturePath, "utf8");
      expect(rendered).toContain("<daisy_bloom>");
      expect(rendered).toContain("```mermaid");
      expect(rendered).toContain("USER_APPEND_MARKER");
    } finally {
      await pool.close();
      await rm(cwd, { recursive: true, force: true });
    }
  }, 20_000);
});

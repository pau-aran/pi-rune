import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCatalogSnapshot } from "../catalog/map";
import { CatalogStore } from "../catalog/store";
import { EventBus } from "../events";
import type { CatalogRoute } from "./catalog";
import {
  createPackageRoutes,
  parsePackageSource,
  parsePiListOutput,
  stepPackageOp,
  type PiPackageRunner,
} from "./packages";

const emptySnapshot = buildCatalogSnapshot({
  state: { model: undefined, thinkingLevel: "off" },
  models: [],
  commands: [],
});

function dispatch(routes: CatalogRoute[], method: string, path: string, body?: unknown): Promise<Response> {
  const url = new URL(path, "http://127.0.0.1:4343");
  const route = routes.find((r) => r.method === method && r.pattern.test(url));
  if (!route) throw new Error(`No route matched ${method} ${path}`);
  const init: RequestInit = body === undefined
    ? { method }
    : { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
  return Promise.resolve(route.handle(new Request(url.toString(), init)));
}

async function readEvent(
  reader: { read(): Promise<{ done: boolean; value?: string }> },
): Promise<Record<string, unknown>> {
  let buf = "";
  while (!buf.includes("\n\n")) {
    const chunk = await reader.read();
    if (chunk.done) throw new Error("SSE stream ended");
    buf += chunk.value ?? "";
  }
  const frame = buf.slice(0, buf.indexOf("\n\n"));
  return JSON.parse(frame.slice(6));
}

async function waitForStatus(routes: CatalogRoute[], want: "done" | "error"): Promise<Record<string, unknown>> {
  for (let i = 0; i < 400; i++) {
    const res = await dispatch(routes, "GET", "/api/pi/packages/status");
    const json = await res.json() as { operation: Record<string, unknown> };
    if (json.operation.status === want) return json.operation;
    if (json.operation.status === "error" || json.operation.status === "done") {
      throw new Error(`Expected status ${want}, got ${JSON.stringify(json.operation)}`);
    }
    await Bun.sleep(25);
  }
  throw new Error(`Timed out waiting for operation status ${want}`);
}

describe("packages helpers", () => {
  test("parsePiListOutput parses user, project, filtered, and empty outputs with ANSI stripped", () => {
    expect(parsePiListOutput("\x1b[2mNo packages installed.\x1b[22m\n")).toEqual([]);
    const raw = [
      "\x1b[1mUser packages:\x1b[22m",
      "  npm:pi-antigravity-acp-provider",
      "    /tmp/agent/npm/node_modules/pi-antigravity-acp-provider",
      "  git:github.com/dmmulroy/pi-claude-cli (filtered)",
      "    /tmp/agent/git/github.com/dmmulroy/pi-claude-cli",
      "",
      "\x1b[1mProject packages:\x1b[22m",
      "  ./local-pkg",
      "    /repo/local-pkg",
    ].join("\n");
    expect(parsePiListOutput(raw)).toEqual([
      {
        source: "npm:pi-antigravity-acp-provider",
        scope: "user",
        filtered: false,
        installedPath: "/tmp/agent/npm/node_modules/pi-antigravity-acp-provider",
      },
      {
        source: "git:github.com/dmmulroy/pi-claude-cli",
        scope: "user",
        filtered: true,
        installedPath: "/tmp/agent/git/github.com/dmmulroy/pi-claude-cli",
      },
      {
        source: "./local-pkg",
        scope: "project",
        filtered: false,
        installedPath: "/repo/local-pkg",
      },
    ]);
  });

  test("parsePackageSource accepts valid sources and rejects flags and control characters", () => {
    expect(parsePackageSource("  npm:@scope/pkg@1.0.0  ")).toBe("npm:@scope/pkg@1.0.0");
    expect(parsePackageSource("git:github.com/owner/repo@v1")).toBe("git:github.com/owner/repo@v1");
    expect(parsePackageSource("./local/pkg")).toBe("./local/pkg");
    expect(parsePackageSource("")).toBeUndefined();
    expect(parsePackageSource("--local")).toBeUndefined();
    expect(parsePackageSource("npm:foo\nbar")).toBeUndefined();
    expect(parsePackageSource("a".repeat(600))).toBeUndefined();
  });

  test("stepPackageOp enforces single running operation and ignores stale IDs", () => {
    let { state, effects } = stepPackageOp({ status: "idle" }, {
      type: "start", id: "1", action: "install", source: "npm:demo",
    });
    expect(state).toEqual({ status: "running", id: "1", action: "install", source: "npm:demo", lines: [] });
    expect(effects).toEqual(["publish-progress"]);

    // Concurrent start ignored while running.
    ({ state, effects } = stepPackageOp(state, {
      type: "start", id: "2", action: "remove", source: "npm:other",
    }));
    expect(state.status).toBe("running");
    expect(effects).toEqual([]);

    // Stale line ignored.
    ({ state, effects } = stepPackageOp(state, { type: "line", id: "2", line: "ignored" }));
    expect(effects).toEqual([]);

    ({ state, effects } = stepPackageOp(state, { type: "line", id: "1", line: "\x1b[2mInstalling...\x1b[22m" }));
    expect(state.status === "running" && state.lines).toEqual(["Installing..."]);
    expect(effects).toEqual(["publish-progress"]);

    ({ state, effects } = stepPackageOp(state, { type: "succeeded", id: "1" }));
    expect(state).toEqual({ status: "done", id: "1", action: "install", source: "npm:demo", lines: ["Installing..."] });
    expect(effects).toEqual(["refresh-and-publish"]);
  });
});

describe("package routes", () => {
  test("lists, installs, serializes concurrent mutations, refreshes catalog, and removes", async () => {
    let installed: string[] = [];
    let probeCount = 0;
    const gate = Promise.withResolvers<void>();
    const runner: PiPackageRunner = {
      async list() {
        if (!installed.length) return { ok: true, stdout: "No packages installed.\n", stderr: "" };
        const stdout = ["User packages:", ...installed.map((s) => `  ${s}`)].join("\n");
        return { ok: true, stdout, stderr: "" };
      },
      async mutate(action, source, { onLine }) {
        onLine(`${action === "install" ? "Installing" : "Removing"} ${source}`);
        if (action === "install") await gate.promise;
        if (action === "install") installed = [...installed, source];
        else installed = installed.filter((s) => s !== source);
        onLine(`${action === "install" ? "Installed" : "Removed"} ${source}`);
        return { ok: true };
      },
    };

    const events = new EventBus();
    const reader = events.stream().body!.pipeThrough(new TextDecoderStream()).getReader();
    expect((await readEvent(reader)).type).toBe("server.connected");

    const catalog = new CatalogStore({
      probe: async () => {
        probeCount += 1;
        return emptySnapshot;
      },
    });
    await catalog.get();
    expect(probeCount).toBe(1);

    const routes = createPackageRoutes(catalog, events, { runner });

    const initial = await dispatch(routes, "GET", "/api/pi/packages");
    expect(initial.status).toBe(200);
    expect(await initial.json()).toEqual({ packages: [], operation: { status: "idle" } });

    const bad = await dispatch(routes, "POST", "/api/pi/packages/install", { source: "--flag" });
    expect(bad.status).toBe(400);

    const started = await dispatch(routes, "POST", "/api/pi/packages/install", { source: "npm:demo-provider" });
    expect(started.status).toBe(202);

    // Concurrent mutation returns 409.
    const conflict = await dispatch(routes, "POST", "/api/pi/packages/remove", { source: "npm:demo-provider" });
    expect(conflict.status).toBe(409);

    gate.resolve();
    const op = await waitForStatus(routes, "done");
    expect(op).toMatchObject({ status: "done", action: "install", source: "npm:demo-provider" });

    // Catalog was invalidated so next read probes again.
    await catalog.get();
    expect(probeCount).toBe(2);

    // Collect emitted SSE events through completion.
    const seenTypes: string[] = [];
    for (let i = 0; i < 12; i++) {
      const evt = await readEvent(reader);
      seenTypes.push(String(evt.type));
      if (evt.type === "pi.packages" && (evt.data as { operation?: { status?: string } }).operation?.status === "done") {
        expect((evt.data as { packages?: unknown[] }).packages).toEqual([
          { source: "npm:demo-provider", scope: "user", filtered: false },
        ]);
        break;
      }
    }
    expect(seenTypes).toContain("integration.updated");
    expect(seenTypes).toContain("provider.updated");
    expect(seenTypes).toContain("model.updated");

    // Remove package.
    const removed = await dispatch(routes, "POST", "/api/pi/packages/remove", { source: "npm:demo-provider" });
    expect(removed.status).toBe(202);
    const removeOp = await waitForStatus(routes, "done");
    expect(removeOp).toMatchObject({ status: "done", action: "remove", source: "npm:demo-provider" });
    const after = await dispatch(routes, "GET", "/api/pi/packages");
    expect(await after.json()).toMatchObject({ packages: [] });

    await reader.cancel();
  });

  test("searches npm registry for keywords:pi-package and reports upstream failures as 502", async () => {
    const requestedUrls: string[] = [];
    const routes = createPackageRoutes(new CatalogStore({ probe: async () => emptySnapshot }), new EventBus(), {
      fetch: async (url) => {
        requestedUrls.push(url);
        if (url.includes("fail")) return new Response("bad gateway", { status: 503 });
        return Response.json({
          total: 1,
          objects: [{
            package: {
              name: "pi-demo-provider",
              version: "1.2.3",
              description: "Demo provider for Pi",
              publisher: { username: "alice" },
              links: { homepage: "https://example.com/pi-demo-provider" },
            },
          }],
        });
      },
    });

    const ok = await dispatch(routes, "GET", "/api/pi/packages/search?q=demo&size=5");
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({
      total: 1,
      packages: [{
        name: "pi-demo-provider",
        source: "npm:pi-demo-provider",
        version: "1.2.3",
        description: "Demo provider for Pi",
        author: "alice",
        url: "https://example.com/pi-demo-provider",
      }],
    });
    expect(requestedUrls[0]).toContain("keywords%3Api-package");
    expect(requestedUrls[0]).toContain("size=5");

    const err = await dispatch(routes, "GET", "/api/pi/packages/search?q=fail");
    expect(err.status).toBe(502);
  });

  test("installs and removes a real local provider package in an isolated agent dir and refreshes catalog", async () => {
    const root = await mkdtemp(join(tmpdir(), "daisy-bloom-pkg-e2e-"));
    const agentDir = join(root, "pi-agent");
    const pkgDir = join(root, "fixture-provider-pkg");
    await mkdir(join(pkgDir, "extensions"), { recursive: true });
    await writeFile(join(pkgDir, "package.json"), JSON.stringify({
      name: "pi-fixture-provider",
      version: "0.1.0",
      keywords: ["pi-package"],
      pi: { extensions: ["./extensions/index.ts"] },
    }));
    await writeFile(join(pkgDir, "extensions", "index.ts"), `
export default function (pi) {
  pi.registerProvider("fixture-ext-provider", {
    name: "Fixture Extension Provider",
    baseUrl: "http://127.0.0.1:1/v1",
    apiKey: "fixture-dummy-key",
    api: "openai-completions",
    models: [{
      id: "fixture-model-1",
      name: "Fixture Model 1",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 32000,
      maxTokens: 4096,
    }],
  });
}
`);
    const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir };
    const catalog = new CatalogStore({ rpc: { env, args: ["--offline"] } });
    const events = new EventBus();
    const routes = createPackageRoutes(catalog, events, { env });
    try {
      // Before install: no packages, no OpenCode Zen/Go, no fixture provider.
      const beforeList = await dispatch(routes, "GET", "/api/pi/packages");
      expect(await beforeList.json()).toMatchObject({ packages: [] });
      const beforeCatalog = await catalog.get(root);
      expect(beforeCatalog.integrations.some((i) => i.id === "opencode" || i.id === "opencode-go")).toBe(false);
      expect(beforeCatalog.providers.some((p) => p.id === "fixture-ext-provider")).toBe(false);

      // Install via unmodified `pi install <pkgDir>`.
      const installRes = await dispatch(routes, "POST", "/api/pi/packages/install", { source: pkgDir });
      expect(installRes.status).toBe(202);
      const installOp = await waitForStatus(routes, "done");
      expect(installOp.status).toBe("done");

      const midList = await dispatch(routes, "GET", "/api/pi/packages");
      const midJson = await midList.json() as { packages: Array<{ source: string }> };
      expect(midJson.packages.length).toBe(1);
      const listedSource = midJson.packages[0]!.source;

      // Catalog was invalidated; next read discovers the extension provider and its model!
      const afterInstall = await catalog.get(root);
      expect(afterInstall.providers.some((p) => p.id === "fixture-ext-provider")).toBe(true);
      expect(afterInstall.models.some((m) => m.providerID === "fixture-ext-provider" && m.id === "fixture-model-1")).toBe(true);

      // Remove via unmodified `pi remove <listedSource>`.
      const removeRes = await dispatch(routes, "POST", "/api/pi/packages/remove", { source: listedSource });
      expect(removeRes.status).toBe(202);
      const removeOp = await waitForStatus(routes, "done");
      expect(removeOp.status).toBe("done");

      const afterList = await dispatch(routes, "GET", "/api/pi/packages");
      expect(await afterList.json()).toMatchObject({ packages: [] });

      const afterRemove = await catalog.get(root);
      expect(afterRemove.providers.some((p) => p.id === "fixture-ext-provider")).toBe(false);
      expect(afterRemove.models.some((m) => m.providerID === "fixture-ext-provider")).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);
});

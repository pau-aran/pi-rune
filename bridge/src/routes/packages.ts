import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { CatalogStore } from "../catalog/store";
import type { EventBus } from "../events";
import { piBin } from "../pi/download";
import { resolvePiCommand } from "../pi/rpc";
import type { CatalogRoute } from "./catalog";
import { publishCatalogRefresh } from "./location-reload";

export type PiPackageScope = "user" | "project";

export type PiInstalledPackage = {
  source: string;
  scope: PiPackageScope;
  filtered: boolean;
  installedPath?: string;
};

export type PiRegistryPackage = {
  name: string;
  source: string;
  version: string;
  description: string;
  author?: string;
  url?: string;
};

export type PiPackageAction = "install" | "remove";

export type PiPackageOperation =
  | { status: "idle" }
  | { status: "running"; id: string; action: PiPackageAction; source: string; lines: string[] }
  | { status: "done"; id: string; action: PiPackageAction; source: string; lines: string[] }
  | { status: "error"; id: string; action: PiPackageAction; source: string; lines: string[]; error: string };

type OpEvent =
  | { type: "start"; id: string; action: PiPackageAction; source: string }
  | { type: "line"; id: string; line: string }
  | { type: "succeeded"; id: string }
  | { type: "failed"; id: string; error: string };

type OpEffect = "publish-progress" | "refresh-and-publish" | "publish-error";

const MAX_LINES = 80;
const LIST_TIMEOUT_MS = 20_000;
const INSTALL_TIMEOUT_MS = 180_000;
const REMOVE_TIMEOUT_MS = 60_000;
const SEARCH_TIMEOUT_MS = 10_000;
const NPM_SEARCH_URL = "https://registry.npmjs.org/-/v1/search";

/** Explicit state machine for serialized Pi package install/remove operations. */
export function stepPackageOp(
  state: PiPackageOperation,
  event: OpEvent,
): { state: PiPackageOperation; effects: OpEffect[] } {
  switch (event.type) {
    case "start":
      if (state.status === "running") return { state, effects: [] };
      return {
        state: { status: "running", id: event.id, action: event.action, source: event.source, lines: [] },
        effects: ["publish-progress"],
      };
    case "line": {
      if (state.status !== "running" || state.id !== event.id) return { state, effects: [] };
      const line = stripVTControlCharacters(event.line).trim();
      if (!line) return { state, effects: [] };
      const lines = [...state.lines, line].slice(-MAX_LINES);
      return { state: { ...state, lines }, effects: ["publish-progress"] };
    }
    case "succeeded":
      if (state.status !== "running" || state.id !== event.id) return { state, effects: [] };
      return {
        state: { status: "done", id: state.id, action: state.action, source: state.source, lines: state.lines },
        effects: ["refresh-and-publish"],
      };
    case "failed":
      if (state.status !== "running" || state.id !== event.id) return { state, effects: [] };
      return {
        state: {
          status: "error",
          id: state.id,
          action: state.action,
          source: state.source,
          lines: state.lines,
          error: event.error,
        },
        effects: ["publish-error"],
      };
  }
}

/** Parse unmodified `pi list` output into structured user/project package entries. */
export function parsePiListOutput(raw: string): PiInstalledPackage[] {
  const packages: PiInstalledPackage[] = [];
  let scope: PiPackageScope | undefined;
  let current: PiInstalledPackage | undefined;
  for (const rawLine of stripVTControlCharacters(raw).split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed === "No packages installed.") continue;
    if (trimmed === "User packages:") {
      scope = "user";
      current = undefined;
      continue;
    }
    if (trimmed === "Project packages:") {
      scope = "project";
      current = undefined;
      continue;
    }
    if (!scope) continue;
    if (rawLine.startsWith("    ") && current) {
      current.installedPath = trimmed;
      continue;
    }
    if (rawLine.startsWith("  ")) {
      const filtered = trimmed.endsWith(" (filtered)");
      const source = filtered ? trimmed.slice(0, -" (filtered)".length).trim() : trimmed;
      if (!source) continue;
      current = { source, scope, filtered };
      packages.push(current);
    }
  }
  return packages;
}

/** Validate a Pi package source string (`npm:...`, `git:...`, URL, or local path). */
export function parsePackageSource(raw: unknown): string | undefined {
  if (typeof raw !== "string") return;
  if (/\p{C}/u.test(raw)) return;
  const source = raw.trim();
  if (!source || source.length > 512 || source.startsWith("-")) return;
  return source;
}

export type PiPackageRunner = {
  list: (cwd: string) => Promise<{ ok: boolean; stdout: string; stderr: string }>;
  mutate: (
    action: PiPackageAction,
    source: string,
    options: { cwd: string; local: boolean; onLine: (line: string) => void },
  ) => Promise<{ ok: boolean; error?: string }>;
};

export type PackageRouteOptions = {
  runner?: PiPackageRunner;
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
  env?: NodeJS.ProcessEnv;
  retireWorkers?: () => Promise<void>;
};

/** Default runner invoking unmodified `pi list|install|remove`. */
export function createPiPackageRunner(envOverrides?: NodeJS.ProcessEnv): PiPackageRunner {
  const spawnArgs = (cwd: string, args: string[]) => {
    const env: NodeJS.ProcessEnv = { ...process.env, ...envOverrides, NO_COLOR: "1", FORCE_COLOR: "0" };
    const bin = piBin(env);
    const resolved = resolvePiCommand(bin, cwd, env, args);
    return { cmd: [resolved.command, ...resolved.args], env };
  };

  return {
    async list(cwd) {
      const { cmd, env } = spawnArgs(cwd, ["list"]);
      const proc = Bun.spawn(cmd, {
        cwd,
        env,
        stdout: "pipe",
        stderr: "pipe",
        signal: AbortSignal.timeout(LIST_TIMEOUT_MS),
      });
      const [stdout, stderr, exit] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { ok: exit === 0, stdout, stderr };
    },
    async mutate(action, source, { cwd, local, onLine }) {
      const args = [action, ...(local ? ["--local"] : []), source];
      const { cmd, env } = spawnArgs(cwd, args);
      const timeout = action === "install" ? INSTALL_TIMEOUT_MS : REMOVE_TIMEOUT_MS;
      const proc = Bun.spawn(cmd, {
        cwd,
        env,
        stdout: "pipe",
        stderr: "pipe",
        signal: AbortSignal.timeout(timeout),
      });
      const errors: string[] = [];
      const pump = async (stream: ReadableStream<Uint8Array>, isErr: boolean) => {
        const reader = stream.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const parts = buf.split(/\r?\n/);
          buf = parts.pop() ?? "";
          for (const part of parts) {
            const clean = stripVTControlCharacters(part).trim();
            if (!clean) continue;
            if (isErr) errors.push(clean);
            onLine(clean);
          }
        }
        buf += decoder.decode();
        const tail = stripVTControlCharacters(buf).trim();
        if (tail) {
          if (isErr) errors.push(tail);
          onLine(tail);
        }
      };
      const [, , exit] = await Promise.all([
        pump(proc.stdout, false),
        pump(proc.stderr, true),
        proc.exited,
      ]);
      if (exit === 0) return { ok: true };
      const message = errors.at(-1) ?? `pi ${action} exited with code ${exit}`;
      return { ok: false, error: message };
    },
  };
}

/** Search npm for packages tagged with the `pi-package` keyword. */
export async function searchPiRegistry(
  query: string,
  size: number,
  fetchFn: (input: string, init?: RequestInit) => Promise<Response> = (input, init) => fetch(input, init),
): Promise<{ total: number; packages: PiRegistryPackage[] }> {
  const clamped = Math.max(1, Math.min(40, Number.isFinite(size) ? Math.floor(size) : 20));
  const trimmed = query.trim();
  const text = trimmed ? `keywords:pi-package ${trimmed}` : "keywords:pi-package";
  const url = `${NPM_SEARCH_URL}?text=${encodeURIComponent(text)}&size=${clamped}`;
  const res = await fetchFn(url, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`npm registry returned HTTP ${res.status}`);
  const payload: unknown = await res.json();
  if (!payload || typeof payload !== "object") return { total: 0, packages: [] };
  const record = payload as { total?: unknown; objects?: unknown };
  const total = typeof record.total === "number" ? record.total : 0;
  const objects = Array.isArray(record.objects) ? record.objects : [];
  const packages: PiRegistryPackage[] = [];
  for (const item of objects) {
    const pkg = item && typeof item === "object" && "package" in item ? (item as { package?: unknown }).package : undefined;
    if (!pkg || typeof pkg !== "object") continue;
    const p = pkg as Record<string, unknown>;
    if (typeof p.name !== "string" || !p.name) continue;
    const links = p.links && typeof p.links === "object" ? (p.links as Record<string, unknown>) : undefined;
    const publisher = p.publisher && typeof p.publisher === "object" ? (p.publisher as Record<string, unknown>) : undefined;
    const author = p.author && typeof p.author === "object" ? (p.author as Record<string, unknown>) : undefined;
    const authorName = typeof author?.name === "string"
      ? author.name
      : typeof publisher?.username === "string"
        ? publisher.username
        : undefined;
    const linkUrl = typeof links?.homepage === "string"
      ? links.homepage
      : typeof links?.repository === "string"
        ? links.repository
        : typeof links?.npm === "string"
          ? links.npm
          : undefined;
    packages.push({
      name: p.name,
      source: `npm:${p.name}`,
      version: typeof p.version === "string" ? p.version : "",
      description: typeof p.description === "string" ? p.description : "",
      ...(authorName ? { author: authorName } : {}),
      ...(linkUrl ? { url: linkUrl } : {}),
    });
  }
  return { total, packages };
}

/** Routes for listing, installing, removing, and discovering Pi packages via unmodified `pi`. */
export function createPackageRoutes(
  catalog: CatalogStore,
  events: EventBus,
  options: PackageRouteOptions = {},
): CatalogRoute[] {
  const runner = options.runner ?? createPiPackageRunner(options.env);
  let opState: PiPackageOperation = { status: "idle" };
  let lastPackages: PiInstalledPackage[] = [];

  async function readPackages(cwd: string): Promise<PiInstalledPackage[]> {
    const res = await runner.list(cwd);
    if (!res.ok) throw new Error(stripVTControlCharacters(res.stderr).trim() || "pi list failed");
    lastPackages = parsePiListOutput(res.stdout);
    return lastPackages;
  }

  function applyOp(event: OpEvent, packages?: PiInstalledPackage[]): PiPackageOperation {
    const next = stepPackageOp(opState, event);
    opState = next.state;
    for (const effect of next.effects) {
      if (effect === "publish-progress" || effect === "publish-error") {
        events.publishExtension("pi.packages", { operation: opState });
      } else if (effect === "refresh-and-publish") {
        catalog.invalidate();
        publishCatalogRefresh(events);
        events.publishExtension("pi.packages", {
          operation: opState,
          ...(packages !== undefined ? { packages } : {}),
        });
      }
    }
    return opState;
  }

  async function handleMutate(action: PiPackageAction, request: Request): Promise<Response> {
    const parsed = await parseMutationBody(request);
    if ("error" in parsed) return Response.json({ message: parsed.error }, { status: 400 });
    if (opState.status === "running") {
      return Response.json({ message: "A package operation is already in progress." }, { status: 409 });
    }
    const cwd = await resolveDirectory(new URL(request.url));
    const target = action === "remove" ? resolveRemoveTarget(parsed.source, lastPackages) : parsed.source;
    const id = randomUUID();
    const started = applyOp({ type: "start", id, action, source: parsed.source });
    void runMutation(id, action, target, cwd, parsed.local);
    return Response.json({ operation: started }, { status: 202 });
  }

  async function runMutation(
    id: string,
    action: PiPackageAction,
    source: string,
    cwd: string,
    local: boolean,
  ): Promise<void> {
    try {
      const result = await runner.mutate(action, source, {
        cwd,
        local,
        onLine: (line) => { applyOp({ type: "line", id, line }); },
      });
      if (result.ok) {
        await options.retireWorkers?.();
        const packages = await readPackages(cwd).catch(() => lastPackages);
        applyOp({ type: "succeeded", id }, packages);
      } else {
        applyOp({ type: "failed", id, error: result.error ?? `pi ${action} failed` });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      applyOp({ type: "failed", id, error: message });
    }
  }

  return [
    {
      method: "GET",
      pattern: new URLPattern({ pathname: "/api/pi/packages" }),
      handle: async (request) => {
        const cwd = await resolveDirectory(new URL(request.url));
        try {
          const packages = opState.status === "running" ? lastPackages : await readPackages(cwd);
          return Response.json({ packages, operation: opState });
        } catch (error) {
          const message = error instanceof Error ? error.message : "Could not list Pi packages";
          return Response.json({ message }, { status: 503 });
        }
      },
    },
    {
      method: "GET",
      pattern: new URLPattern({ pathname: "/api/pi/packages/status" }),
      handle: () => Response.json({ operation: opState }),
    },
    {
      method: "GET",
      pattern: new URLPattern({ pathname: "/api/pi/packages/search" }),
      handle: async (request) => {
        const url = new URL(request.url);
        const query = url.searchParams.get("q") ?? "";
        const sizeParam = url.searchParams.get("size");
        const size = sizeParam ? Number(sizeParam) : 20;
        try {
          const result = await searchPiRegistry(query, size, options.fetch);
          return Response.json(result);
        } catch (error) {
          const message = error instanceof Error ? error.message : "Package search failed";
          return Response.json({ message }, { status: 502 });
        }
      },
    },
    {
      method: "POST",
      pattern: new URLPattern({ pathname: "/api/pi/packages/install" }),
      handle: (request) => handleMutate("install", request),
    },
    {
      method: "POST",
      pattern: new URLPattern({ pathname: "/api/pi/packages/remove" }),
      handle: (request) => handleMutate("remove", request),
    },
  ];
}

async function parseMutationBody(request: Request): Promise<{ source: string; local: boolean } | { error: string }> {
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    return { error: "Content-Type must be application/json." };
  }
  const body: unknown = await request.json().catch(() => undefined);
  if (!body || typeof body !== "object" || !("source" in body)) {
    return { error: "Enter a package source such as npm:name or git:github.com/owner/repo." };
  }
  const source = parsePackageSource((body as { source?: unknown }).source);
  if (!source) {
    return { error: "Enter a valid single-line package source (cannot start with '-')." };
  }
  const local = "local" in body && (body as { local?: unknown }).local === true;
  return { source, local };
}

function resolveRemoveTarget(source: string, installed: readonly PiInstalledPackage[]): string {
  // Pi stores local packages relative to settings.json, so `pi remove` from another cwd
  // needs the resolved absolute installedPath printed by `pi list`.
  if (/^(?:npm:|git:|https?:\/\/|ssh:\/\/)/i.test(source) || isAbsolute(source)) return source;
  return installed.find((pkg) => pkg.source === source && pkg.installedPath)?.installedPath ?? source;
}

async function resolveDirectory(url: URL): Promise<string> {
  const requested = url.searchParams.get("location[directory]");
  if (requested && isAbsolute(requested)) {
    try {
      if ((await stat(requested)).isDirectory()) return requested;
    } catch {
      // Fall back to process.cwd() if directory doesn't exist.
    }
  }
  return process.cwd();
}

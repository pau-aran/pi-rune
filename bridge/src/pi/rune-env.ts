import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import browserExtensionSource from "../browser/extension.ts" with { type: "text" };
import skillMarkdown from "../../../skills/daisy-bloom/SKILL.md" with { type: "text" };
import connectionsExtensionSource from "../connections/extension.ts" with { type: "text" };
import mcpExtensionSource from "../mcp/extension.ts" with { type: "text" };
import hostExtensionSource from "./rune-extension.ts" with { type: "text" };
import { TERMINAL_SHELL_PREFERENCE_FILE, WINDOWS_GIT_BASH_PATH } from "../local/shell";
import type { PiPoolOptions } from "./index";
import { openCodeSessionId } from "../translate/session/history";

/** Bundled `skills/daisy-bloom/SKILL.md` text for `--skill` output and compiled bridge binaries. */
export const DAISY_BLOOM_SKILL_MARKDOWN: string = skillMarkdown;

/** Mutable bridge endpoint coordinates populated as the HTTP server binds and registers. */
export type BridgeEndpointRef = {
  url?: string;
  serviceFile?: string;
};

/** Resolve or materialize the `skills/daisy-bloom` directory passed to Pi via `--skill`. */
export function resolveDaisyBloomSkillDirectory(stateDirectory?: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const override = env.DAISY_BLOOM_SKILL_DIR ?? env.PI_RUNE_SKILL_DIR;
  if (override !== undefined) {
    const trimmed = override.trim();
    return !trimmed || trimmed === "none" ? undefined : resolve(trimmed);
  }
  if (!isVirtualBunfsPath(import.meta.dir)) {
    const repoSkillDir = resolve(import.meta.dir, "..", "..", "..", "skills", "daisy-bloom");
    if (existsSync(join(repoSkillDir, "SKILL.md"))) return repoSkillDir;
  }
  if (!stateDirectory) return undefined;
  const targetDir = join(stateDirectory, "skills", "daisy-bloom");
  const targetFile = join(targetDir, "SKILL.md");
  writeFileIfChanged(targetDir, targetFile, DAISY_BLOOM_SKILL_MARKDOWN, 0o644);
  return targetDir;
}

/** The host UI Pi extension (`rune-extension.ts`), written to the state directory in a compiled bridge. */
export function resolveHostExtension(stateDirectory?: string): string | undefined {
  if (!isVirtualBunfsPath(import.meta.dir)) return resolve(import.meta.dir, "rune-extension.ts");
  if (!stateDirectory) return undefined;
  const targetDir = join(stateDirectory, "extensions");
  const targetFile = join(targetDir, "daisy-bloom-host.ts");
  // SAFETY: Bun's text import returns source, but TypeScript checks the module's normal export.
  writeFileIfChanged(targetDir, targetFile, hostExtensionSource as unknown as string, 0o644);
  return targetFile;
}

/** The browser tools' Pi extension (`browser/extension.ts`), written to the state directory in a compiled bridge. */
export function resolveBrowserExtension(stateDirectory?: string): string | undefined {
  if (!isVirtualBunfsPath(import.meta.dir)) return resolve(import.meta.dir, "..", "browser", "extension.ts");
  if (!stateDirectory) return undefined;
  const targetDir = join(stateDirectory, "extensions");
  const targetFile = join(targetDir, "daisy-bloom-browser.ts");
  // SAFETY: Bun's text import returns source, but TypeScript checks the module's normal export.
  writeFileIfChanged(targetDir, targetFile, browserExtensionSource as unknown as string, 0o644);
  return targetFile;
}

/** The platform tools' Pi extension (`connections/extension.ts`), written to the state directory in a compiled bridge. */
export function resolveConnectionsExtension(stateDirectory?: string): string | undefined {
  if (!isVirtualBunfsPath(import.meta.dir)) return resolve(import.meta.dir, "..", "connections", "extension.ts");
  if (!stateDirectory) return undefined;
  const targetDir = join(stateDirectory, "extensions");
  const targetFile = join(targetDir, "daisy-bloom-connections.ts");
  // SAFETY: Bun's text import returns source, but TypeScript checks the module's normal export.
  writeFileIfChanged(targetDir, targetFile, connectionsExtensionSource as unknown as string, 0o644);
  return targetFile;
}

/** The MCP catalog tools' Pi extension (`mcp/extension.ts`), written to the state directory in a compiled bridge. */
export function resolveMcpExtension(stateDirectory?: string): string | undefined {
  if (!isVirtualBunfsPath(import.meta.dir)) return resolve(import.meta.dir, "..", "mcp", "extension.ts");
  if (!stateDirectory) return undefined;
  const targetDir = join(stateDirectory, "extensions");
  const targetFile = join(targetDir, "daisy-bloom-mcp.ts");
  // SAFETY: Bun's text import returns source, but TypeScript checks the module's normal export.
  writeFileIfChanged(targetDir, targetFile, mcpExtensionSource as unknown as string, 0o644);
  return targetFile;
}

/** Materialize a `daisy-bloom` CLI shim in `<stateDirectory>/bin` pointing at the running bridge entrypoint. */
export function ensureDaisyBloomCliShim(stateDirectory?: string): string | undefined {
  if (!stateDirectory) return undefined;
  const binDir = join(stateDirectory, "bin");
  const isCompiled = isVirtualBunfsPath(import.meta.dir);
  const entryScript = resolve(import.meta.dir, "..", "index.ts");
  if (process.platform === "win32") {
    const target = join(binDir, "daisy-bloom.cmd");
    const body = isCompiled
      ? `@echo off\r\n"${process.execPath}" %*\r\n`
      : `@echo off\r\n"${process.execPath}" run "${entryScript}" %*\r\n`;
    writeFileIfChanged(binDir, target, body, 0o755);
    return binDir;
  }
  const target = join(binDir, "daisy-bloom");
  const execLine = isCompiled
    ? `exec ${shellQuotePosix(process.execPath)} "$@"`
    : `exec ${shellQuotePosix(process.execPath)} run ${shellQuotePosix(entryScript)} "$@"`;
  writeFileIfChanged(binDir, target, `#!/bin/sh\n${execLine}\n`, 0o755);
  return binDir;
}

/** Build the PiProcessPool `spawnOptions` callback that injects Rune session context and `--skill`. */
export function createBridgeSpawnOptions(options: {
  stateDirectory?: string;
  endpoint: BridgeEndpointRef;
  /** The browser tools' variables for a session (`browser/routes.ts`). */
  browserEnv?: (sessionID: string) => Record<string, string>;
  /** The platform tools' variables for a session (`connections/routes.ts`). */
  connectionsEnv?: (sessionID: string) => Record<string, string>;
  /** The MCP catalog tools' variables for a session (`mcp/routes.ts`). */
  mcpEnv?: (sessionID: string) => Record<string, string>;
  custom?: PiPoolOptions["spawnOptions"];
}): PiPoolOptions["spawnOptions"] {
  const skillDir = resolveDaisyBloomSkillDirectory(options.stateDirectory);
  const hostExtension = resolveHostExtension(options.stateDirectory);
  const browserExtension = options.browserEnv ? resolveBrowserExtension(options.stateDirectory) : undefined;
  const connectionsExtension = options.connectionsEnv ? resolveConnectionsExtension(options.stateDirectory) : undefined;
  const mcpExtension = options.mcpEnv ? resolveMcpExtension(options.stateDirectory) : undefined;
  const binDir = ensureDaisyBloomCliShim(options.stateDirectory);

  return (piId, cwd) => {
    const extra = options.custom?.(piId, cwd);
    const basePathKey = process.platform === "win32" && !("PATH" in process.env) && "Path" in process.env ? "Path" : "PATH";
    const inheritedPath = extra?.env?.[basePathKey] ?? process.env[basePathKey] ?? "";
    const env: NodeJS.ProcessEnv = {
      DAISY_BLOOM_SESSION_ID: openCodeSessionId(piId),
      ...(process.platform === "win32" && options.stateDirectory ? {
        DAISY_BLOOM_TERMINAL_SHELL_FILE: resolve(options.stateDirectory, TERMINAL_SHELL_PREFERENCE_FILE),
        DAISY_BLOOM_GIT_BASH: WINDOWS_GIT_BASH_PATH,
      } : {}),
      ...(browserExtension ? options.browserEnv?.(openCodeSessionId(piId)) : {}),
      ...(connectionsExtension ? options.connectionsEnv?.(openCodeSessionId(piId)) : {}),
      ...(mcpExtension ? options.mcpEnv?.(openCodeSessionId(piId)) : {}),
      ...(options.endpoint.url ? { DAISY_BLOOM_URL: options.endpoint.url } : {}),
      ...(options.endpoint.serviceFile ? { DAISY_BLOOM_SERVICE_FILE: options.endpoint.serviceFile } : {}),
      ...extra?.env,
      ...(binDir ? { [basePathKey]: prependPath(binDir, inheritedPath) } : {}),
    };
    const args: string[] = [
      ...(skillDir ? ["--skill", skillDir] : []),
      ...(hostExtension ? ["--extension", hostExtension] : []),
      ...(browserExtension ? ["--extension", browserExtension] : []),
      ...(connectionsExtension ? ["--extension", connectionsExtension] : []),
      ...(mcpExtension ? ["--extension", mcpExtension] : []),
      ...(extra?.args ?? []),
    ];
    return { env, args };
  };
}

export function isVirtualBunfsPath(dir: string): boolean {
  return dir.includes("$bunfs") || dir.includes("~BUN");
}

function prependPath(dir: string, existing: string): string {
  if (!existing) return dir;
  const parts = existing.split(delimiter);
  if (parts[0] === dir) return existing;
  return `${dir}${delimiter}${existing}`;
}

function shellQuotePosix(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function writeFileIfChanged(dir: string, target: string, content: string, mode: number): void {
  try {
    if (existsSync(target) && readFileSync(target, "utf8") === content) return;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const temp = `${target}.${process.pid}.tmp`;
    writeFileSync(temp, content, { mode });
    if (process.platform !== "win32") chmodSync(temp, mode);
    renameSync(temp, target);
  } catch (error) {
    console.error(`Daisy Bloom could not prepare ${target}:`, error instanceof Error ? error.message : "unknown error");
  }
}

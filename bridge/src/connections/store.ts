// Where connections come from: the global `<stateDirectory>/connections.json` (or
// `DAISY_BLOOM_CONNECTIONS`), with the workspace's `<cwd>/.daisy-bloom/connections.json` merged on top by
// `id`. A project can replace a config, but not mix fields from different trust domains, relax a
// global policy or change its `platform`, `env` or `stage`. A connection only the project defines is
// `read-only`. Both files hold `{ "connections": [ … ] }`. A global config value may be a
// `${ENV_VAR}` reference, expanded only when a driver runs; a project config value may not.

import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { daisyBloomDirectory } from "../daisy-bloom-directory";
import { CATALOG, connectionFieldHasUrlCredentials, hasConnectionSecret } from "./catalog";
import { PLATFORMS, POLICIES, type Connection, type PlatformId, type Policy } from "./types";

/**
 * Config keys a workspace file may not set: each names a program to run or redirects where the
 * person's own credentials (profiles, SSO, the default credential chains) are sent.
 */
export const GLOBAL_ONLY_KEYS: Record<string, readonly string[]> = {
  airflow: ["base_url"],
  mcp: ["command", "args", "env", "cwd", "url"],
  dbt: ["dbt_bin", "profiles_dir"],
  postgres: ["host_port", "sqlalchemy_uri", "options"],
  s3: ["aws_endpoint_url"],
  databricks: ["workspace_url", "options"],
  snowflake: ["account_id", "options", "private_key_path"],
};

/** The effective connection’s source after applying workspace overrides. */
export type ConnectionOrigin = "global" | "project-only" | "override";
type ConnectionEntry = { fields: Record<string, unknown>; origin: ConnectionOrigin };
const PROJECT_ONLY_NOTE = "Read-only because this connection is defined only in the workspace's .daisy-bloom/connections.json.";

export type LoadedConnections = { connections: Connection[]; origins: Map<string, ConnectionOrigin>; errors: string[] };

/** Resolve the global connections file, including the legacy environment override. */
export function globalConnectionFile(stateDirectory: string | undefined, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const override = env.DAISY_BLOOM_CONNECTIONS ?? env.PI_RUNE_CONNECTIONS;
  return override || (stateDirectory ? join(stateDirectory, "connections.json") : undefined);
}

export function connectionFiles(cwd: string, stateDirectory: string | undefined, env: NodeJS.ProcessEnv): string[] {
  const global = globalConnectionFile(stateDirectory, env);
  return [...(global ? [global] : []), join(daisyBloomDirectory(cwd, "."), "connections.json")];
}

export function loadConnections(cwd: string, stateDirectory: string | undefined, env: NodeJS.ProcessEnv = process.env): LoadedConnections {
  const merged = new Map<string, ConnectionEntry>();
  const errors: string[] = [];
  const files = connectionFiles(cwd, stateDirectory, env);
  for (const [index, file] of files.entries()) {
    const project = index === files.length - 1;
    for (const entry of readEntries(file, errors)) {
      const id = entry.id;
      if (typeof id !== "string" || !id) {
        errors.push(`${file}: a connection has no id`);
        continue;
      }
      const base = merged.get(id);
      if (project && base && Object.hasOwn(entry, "platform") && entry.platform !== base.fields.platform) {
        errors.push(`${file}: ${id}: project override cannot change the connection platform`);
        continue;
      }
      const fields = mergeConnectionFields(base?.fields, entry, project ? "project" : "global");
      const problem = project ? projectConfigProblem(entry, fields.platform) : undefined;
      const origin = !project ? "global" : !base || base.origin === "project-only" ? "project-only" : "override";
      if (problem) errors.push(`${file}: ${id}: ${problem}`);
      else merged.set(id, { fields, origin });
    }
  }
  const connections: Connection[] = [];
  const origins = new Map<string, ConnectionOrigin>();
  for (const { fields, origin } of merged.values()) {
    const connection = toConnection(fields, origin);
    if (typeof connection === "string") {
      errors.push(connection);
      continue;
    }
    connections.push(connection);
    origins.set(connection.id, origin);
  }
  return { connections, origins, errors };
}

function mergeConnectionFields(base: Record<string, unknown> | undefined, entry: Record<string, unknown>, source: "global" | "project"): Record<string, unknown> {
  if (!base) return entry;
  const next = { ...base, ...entry };
  const basePolicy = base.policy === undefined ? "confirm-writes" : base.policy;
  const ceiling = POLICIES.findIndex((policy) => policy === basePolicy);
  if (ceiling < 0 && source === "project") next.policy = base.policy;
  if (ceiling >= 0 && POLICIES.findIndex((policy) => policy === next.policy) > ceiling) next.policy = basePolicy;
  if (source === "project") {
    next.env = base.env;
    next.stage = base.stage;
  }
  return next;
}

function projectConfigProblem(entry: Record<string, unknown>, platform: unknown): string | undefined {
  if (/\$\{[^{}]*\}/.test(JSON.stringify(entry))) return "${…} environment references may only be used in the global connections file";
  // Check only the replacement config, never the global config inherited by a metadata override.
  const { config } = entry;
  if (!isRecord(config) || typeof platform !== "string" || !Object.hasOwn(GLOBAL_ONLY_KEYS, platform)) return undefined;
  const refused = GLOBAL_ONLY_KEYS[platform]?.filter((key) => Object.hasOwn(config, key)) ?? [];
  if (refused.length > 0) return `config.${refused.join(", config.")} may only be set in the global connections file`;
  return undefined;
}

/** Expand `${NAME}` from `env`, or report missing names. The store rejects references in project config. */
export function expandConfig(config: Record<string, unknown>, env: NodeJS.ProcessEnv): { ok: true; config: Record<string, unknown> } | { ok: false; missing: string[] } {
  const missing = new Set<string>();
  const expand = (value: unknown): unknown => {
    if (typeof value === "string") {
      return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => {
        const found = env[name];
        if (found === undefined) missing.add(name);
        return found ?? "";
      });
    }
    if (Array.isArray(value)) return value.map(expand);
    if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, expand(inner)]));
    return value;
  };
  const expanded = expand(config) as Record<string, unknown>;
  return missing.size > 0 ? { ok: false, missing: [...missing] } : { ok: true, config: expanded };
}

function readEntries(file: string, errors: string[]): Record<string, unknown>[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") errors.push(`${file}: ${(error as Error).message}`);
    return [];
  }
  let parsed: { connections?: unknown } | null;
  try {
    parsed = JSON.parse(text);
  } catch {
    errors.push(`${file}: invalid JSON`);
    return [];
  }
  if (!Array.isArray(parsed?.connections)) {
    errors.push(`${file}: expected { "connections": [ … ] }`);
    return [];
  }
  if (!parsed.connections.every(isRecord)) errors.push(`${file}: each connection must be an object`);
  return parsed.connections.filter(isRecord);
}

/** Read unexpanded global entries. Refuse to silently overwrite a broken file. */
export function readGlobalRaw(file: string): Record<string, unknown>[] {
  const errors: string[] = [];
  const entries = readEntries(file, errors);
  if (errors.length) throw new Error(errors.join("; "));
  return entries;
}

type GlobalUpsertOptions = { createOnly?: boolean; keepSecrets?: string[]; secretFields?: readonly string[] };
type GlobalUpsertResult = { status: "saved"; connection: Connection } | { status: "invalid" | "duplicate"; error: string };

/** Save one global connection without expanding its config or changing other entries. */
export function upsertGlobalConnection(file: string, entry: unknown, options: GlobalUpsertOptions = {}): GlobalUpsertResult {
  if (!isRecord(entry) || typeof entry.id !== "string" || !/^[A-Za-z0-9._-]+$/.test(entry.id)) {
    return { status: "invalid", error: "Connection id must contain only letters, numbers, dots, underscores or hyphens." };
  }
  if (entry.label !== undefined && typeof entry.label !== "string") return { status: "invalid", error: "Connection label must be a string." };
  const connection = toConnection(entry, "global");
  if (typeof connection === "string") return { status: "invalid", error: connection };
  if (!connection.env.trim()) return { status: "invalid", error: "Connection env must not be empty." };

  const entries = readGlobalRaw(file);
  const previous = entries.find(({ id }) => id === connection.id);
  if (previous && options.createOnly) return { status: "duplicate", error: "A global connection with that id already exists." };
  const secretFields = options.secretFields ?? CATALOG[connection.platform]?.fields.filter(({ secret }) => secret).map(({ name }) => name) ?? [];
  const config = { ...connection.config };
  if (previous?.platform === connection.platform && isRecord(previous.config)) {
    for (const key of options.keepSecrets ?? []) {
      if (!Object.hasOwn(previous.config, key)) continue;
      const value = previous.config[key];
      if (!secretFields.includes(key) && !connectionFieldHasUrlCredentials(key, value)) continue;
      if (!Object.hasOwn(config, key) || !hasConnectionSecret(config[key])) {
        Object.defineProperty(config, key, { value, enumerable: true, writable: true, configurable: true });
      }
    }
  }
  const saved = { ...connection, config };
  writeGlobalConnections(file, previous ? entries.map((item) => item === previous ? saved : item) : [...entries, saved]);
  return { status: "saved", connection: saved };
}

/** Remove a global id; never edit a workspace file. */
export function deleteGlobalConnection(file: string, id: string): boolean {
  const entries = readGlobalRaw(file);
  const remaining = entries.filter((entry) => entry.id !== id);
  if (remaining.length === entries.length) return false;
  writeGlobalConnections(file, remaining);
  return true;
}

function writeGlobalConnections(file: string, connections: Record<string, unknown>[]): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify({ connections }, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    if (process.platform !== "win32") chmodSync(temp, 0o600);
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

function toConnection(entry: Record<string, unknown>, origin: ConnectionOrigin): Connection | string {
  // SAFETY: The caller checks the id before parsing the remaining fields.
  const id = entry.id as string;
  const { platform, label, stage, env = "dev", policy = "confirm-writes", config = {} } = entry;
  if (!PLATFORMS.includes(platform as PlatformId)) return `${id}: unknown platform ${JSON.stringify(platform)} (one of ${PLATFORMS.join(", ")})`;
  if (!POLICIES.includes(policy as Policy)) return `${id}: unknown policy ${JSON.stringify(policy)} (one of ${POLICIES.join(", ")})`;
  if (typeof env !== "string" || (stage !== undefined && typeof stage !== "string") || !isRecord(config)) return `${id}: env and stage must be strings, config an object`;
  // SAFETY: The membership checks above establish the platform and policy types.
  return {
    id, platform: platform as PlatformId, ...(typeof label === "string" && label ? { label } : {}), ...(stage ? { stage } : {}), env, config,
    ...(origin === "project-only" ? { policy: "read-only", policy_note: PROJECT_ONLY_NOTE } : { policy: policy as Policy }),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

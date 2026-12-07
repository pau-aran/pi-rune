// Where connections come from: the global `<stateDirectory>/connections.json` (or
// `DAISY_BLOOM_CONNECTIONS`), with the workspace's `<cwd>/.daisy-bloom/connections.json` merged on top by
// `id`. A project can replace a config, but not mix fields from different trust domains, relax a
// global policy or change its `platform`, `env` or `stage`. A connection only the project defines is
// `read-only`. Both files hold `{ "connections": [ … ] }`. A global config value may be a
// `${ENV_VAR}` reference, expanded only when a driver runs; a project config value may not.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { daisyBloomDirectory } from "../daisy-bloom-directory";
import { PLATFORMS, POLICIES, type Connection, type PlatformId, type Policy } from "./types";

/**
 * Config keys a workspace file may not set: each names a program to run or redirects where the
 * person's own credentials (profiles, SSO, the default credential chains) are sent.
 */
const GLOBAL_ONLY_KEYS: Record<string, readonly string[]> = {
  airflow: ["base_url"],
  mcp: ["command", "args", "env", "cwd", "url"],
  dbt: ["dbt_bin", "profiles_dir"],
  postgres: ["host_port", "sqlalchemy_uri", "options"],
  s3: ["aws_endpoint_url"],
  databricks: ["workspace_url", "options"],
  snowflake: ["account_id", "options", "private_key_path"],
};

type ConnectionEntry = { fields: Record<string, unknown>; origin: "global" | "project-only" };
const PROJECT_ONLY_NOTE = "Read-only because this connection is defined only in the workspace's .daisy-bloom/connections.json.";

export type LoadedConnections = { connections: Connection[]; errors: string[] };

export function connectionFiles(cwd: string, stateDirectory: string | undefined, env: NodeJS.ProcessEnv): string[] {
  const override = env.DAISY_BLOOM_CONNECTIONS ?? env.PI_RUNE_CONNECTIONS;
  const global = override || (stateDirectory ? join(stateDirectory, "connections.json") : undefined);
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
      if (problem) errors.push(`${file}: ${id}: ${problem}`);
      else merged.set(id, { fields, origin: base?.origin ?? (project ? "project-only" : "global") });
    }
  }
  const connections: Connection[] = [];
  for (const { fields, origin } of merged.values()) {
    const connection = toConnection(fields, origin);
    if (typeof connection === "string") errors.push(connection);
    else connections.push(connection);
  }
  return { connections, errors };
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

function toConnection(entry: Record<string, unknown>, origin: ConnectionEntry["origin"]): Connection | string {
  // SAFETY: loadConnections checks the id before merging any entry.
  const id = entry.id as string;
  const { platform, stage, env = "dev", policy = "confirm-writes", config = {} } = entry;
  if (!PLATFORMS.includes(platform as PlatformId)) return `${id}: unknown platform ${JSON.stringify(platform)} (one of ${PLATFORMS.join(", ")})`;
  if (!POLICIES.includes(policy as Policy)) return `${id}: unknown policy ${JSON.stringify(policy)} (one of ${POLICIES.join(", ")})`;
  if (typeof env !== "string" || (stage !== undefined && typeof stage !== "string") || !isRecord(config)) return `${id}: env and stage must be strings, config an object`;
  // SAFETY: The membership checks above establish the platform and policy types.
  return {
    id, platform: platform as PlatformId, ...(stage ? { stage } : {}), env, config,
    ...(origin === "project-only" ? { policy: "read-only", policy_note: PROJECT_ONLY_NOTE } : { policy: policy as Policy }),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

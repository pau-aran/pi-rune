// One-click local sign-in and read-only local profile discovery for the Connections UI.
// Profile discovery reads only non-secret config files (~/.databrickscfg, ~/.aws/config,
// and gcloud configuration) without spawning subprocesses or returning credentials.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { runDriver as defaultRunDriver, type RunContext } from "./runner";
import { expandConfig } from "./store";
import type { Connection, DriverResult } from "./types";

/** Timeout for interactive browser sign-in CLIs (3 minutes). */
const LOGIN_TIMEOUT_MS = 180_000;

const DATABRICKS_KEYS = new Set(["host"]);
const AWS_KEYS = new Set(["region", "sso_start_url", "sso_session"]);
const GCLOUD_KEYS = new Set(["project"]);

export type DiscoveredDatabricksProfile = {
  name: string;
  host?: string;
};

export type DiscoveredAwsProfile = {
  name: string;
  sso?: boolean;
  region?: string;
};

export type DiscoveredProfiles = {
  databricksProfiles: DiscoveredDatabricksProfile[];
  awsProfiles: DiscoveredAwsProfile[];
  gcloudProject?: string;
};

export type LoginResult =
  | { ok: true; message: string; data?: unknown }
  | { ok: false; error: string };

export type CommandResult = { code: number; stdout: string; stderr: string };

export type LoginDeps = {
  runCommand?: (command: string[], options: { cwd: string; env: NodeJS.ProcessEnv; signal?: AbortSignal; timeoutMs: number }) => Promise<CommandResult>;
  runDriver?: (connection: Connection, op: "test", args: Record<string, unknown>, context: RunContext) => Promise<DriverResult>;
};

type CliOutcome =
  | { status: "ok"; stdout: string; stderr: string }
  | { status: "missing"; detail: string }
  | { status: "aborted" }
  | { status: "timeout" }
  | { status: "failed"; code: number; detail: string };

/**
 * Best-effort, read-only discovery of local Databricks, AWS, and Google Cloud profiles.
 * Never throws, never spawns subprocesses, and never reads or returns secrets.
 */
export function discoverLocalProfiles(env: NodeJS.ProcessEnv = process.env, homeDir = homedir()): DiscoveredProfiles {
  const databricksProfiles = discoverDatabricksProfiles(env, homeDir);
  const awsProfiles = discoverAwsProfiles(env, homeDir);
  const gcloudProject = discoverGcloudProject(env, homeDir);
  return { databricksProfiles, awsProfiles, ...(gcloudProject ? { gcloudProject } : {}) };
}

/**
 * Run the platform's local sign-in flow (interactive CLI or browser SSO via driver)
 * and verify connectivity with the connection's `test` operation.
 */
export async function loginConnection(connection: Connection, context: RunContext, deps?: LoginDeps): Promise<LoginResult> {
  const runCommand = deps?.runCommand ?? defaultRunCommand;
  const runDriver = deps?.runDriver ?? defaultRunDriver;

  switch (connection.platform) {
    case "databricks":
      return loginDatabricks(connection, context, runCommand, runDriver);
    case "snowflake":
      return testConnection(runDriver, connection, context, "Signed in to Snowflake.");
    case "bigquery":
      return loginBigQuery(connection, context, runCommand, runDriver);
    case "s3":
      return loginS3(connection, context, runCommand, runDriver);
    default:
      return testConnection(runDriver, connection, context, "Connected.");
  }
}

async function loginDatabricks(
  connection: Connection,
  context: RunContext,
  runCommand: NonNullable<LoginDeps["runCommand"]>,
  runDriver: NonNullable<LoginDeps["runDriver"]>,
): Promise<LoginResult> {
  const workspaceUrl = expandStringField(connection.config.workspace_url, context.env, connection.id);
  if (!workspaceUrl.ok) return { ok: false, error: workspaceUrl.error };
  const profile = expandStringField(connection.config.profile, context.env, connection.id);
  if (!profile.ok) return { ok: false, error: profile.error };
  const authType = expandStringField(connection.config.auth_type, context.env, connection.id);
  if (!authType.ok) return { ok: false, error: authType.error };

  const host = workspaceUrl.value ?? (profile.value ? lookupDatabricksHost(profile.value, context.env) : undefined);

  if (authType.value === "external-browser") {
    return testConnection(runDriver, connection, context, "Signed in to Databricks.");
  }

  const hasToken = hasNonEmptyString(connection.config.token);
  const hasClientId = hasNonEmptyString(connection.config.client_id);
  const shouldRunCli = !hasToken && !hasClientId && (Boolean(profile.value) || Boolean(host));

  if (shouldRunCli) {
    const command = [
      "databricks",
      "auth",
      "login",
      ...(host ? ["--host", host] : []),
      ...(profile.value ? ["--profile", profile.value] : []),
    ];
    const outcome = await runCli(runCommand, command, context);
    if (outcome.status === "missing") {
      if (host) {
        const browserConnection: Connection = {
          ...connection,
          config: { ...connection.config, auth_type: "external-browser" },
        };
        return testConnection(runDriver, browserConnection, context, "Signed in to Databricks.");
      }
      return {
        ok: false,
        error: "Databricks CLI is not installed and no workspace URL is configured. Install the Databricks CLI or set workspace_url.",
      };
    }
    if (outcome.status !== "ok") {
      return { ok: false, error: formatCliFailure("databricks auth login", outcome) };
    }
  }

  return testConnection(runDriver, connection, context, "Signed in to Databricks.");
}

async function loginBigQuery(
  connection: Connection,
  context: RunContext,
  runCommand: NonNullable<LoginDeps["runCommand"]>,
  runDriver: NonNullable<LoginDeps["runDriver"]>,
): Promise<LoginResult> {
  const outcome = await runCli(runCommand, ["gcloud", "auth", "application-default", "login"], context);
  if (outcome.status === "missing") {
    return {
      ok: false,
      error: "Google Cloud CLI (gcloud) is not installed. Install the Google Cloud CLI and try again.",
    };
  }
  if (outcome.status !== "ok") {
    return { ok: false, error: formatCliFailure("gcloud auth application-default login", outcome) };
  }
  return testConnection(runDriver, connection, context, "Signed in to Google Cloud.");
}

async function loginS3(
  connection: Connection,
  context: RunContext,
  runCommand: NonNullable<LoginDeps["runCommand"]>,
  runDriver: NonNullable<LoginDeps["runDriver"]>,
): Promise<LoginResult> {
  const awsProfile = expandStringField(connection.config.aws_profile, context.env, connection.id);
  if (!awsProfile.ok) return { ok: false, error: awsProfile.error };

  if (awsProfile.value) {
    const outcome = await runCli(runCommand, ["aws", "sso", "login", "--profile", awsProfile.value], context);
    if (outcome.status === "missing") {
      return {
        ok: false,
        error: "AWS CLI (aws) is not installed. Install the AWS CLI and try again.",
      };
    }
    if (outcome.status !== "ok") {
      return { ok: false, error: formatCliFailure("aws sso login", outcome) };
    }
  }

  return testConnection(runDriver, connection, context, "Signed in to AWS.");
}

async function testConnection(
  runDriver: NonNullable<LoginDeps["runDriver"]>,
  connection: Connection,
  context: RunContext,
  successMessage: string,
): Promise<LoginResult> {
  if (context.signal?.aborted) return { ok: false, error: "Sign-in cancelled." };
  try {
    const result = await runDriver(connection, "test", {}, context);
    if (!result.ok) return { ok: false, error: result.error };
    return { ok: true, message: successMessage, ...(result.data !== undefined ? { data: result.data } : {}) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function discoverDatabricksProfiles(env: NodeJS.ProcessEnv, homeDir: string): DiscoveredDatabricksProfile[] {
  const path = resolveConfigPath(env.DATABRICKS_CONFIG_FILE, homeDir) ?? join(homeDir, ".databrickscfg");
  const text = readOptionalFile(path);
  if (!text) return [];
  const profiles: DiscoveredDatabricksProfile[] = [];
  for (const [name, values] of parseIni(text, DATABRICKS_KEYS)) {
    const host = values.get("host");
    profiles.push({ name, ...(host ? { host } : {}) });
  }
  return profiles;
}

function discoverAwsProfiles(env: NodeJS.ProcessEnv, homeDir: string): DiscoveredAwsProfile[] {
  const path = resolveConfigPath(env.AWS_CONFIG_FILE, homeDir) ?? join(homeDir, ".aws", "config");
  const text = readOptionalFile(path);
  if (!text) return [];
  const profiles: DiscoveredAwsProfile[] = [];
  for (const [section, values] of parseIni(text, AWS_KEYS)) {
    const name = awsProfileName(section);
    if (!name) continue;
    const region = values.get("region");
    const sso = Boolean(values.get("sso_start_url") || values.get("sso_session"));
    profiles.push({ name, ...(sso ? { sso: true } : {}), ...(region ? { region } : {}) });
  }
  return profiles;
}

function awsProfileName(section: string): string | undefined {
  if (section === "default") return "default";
  const match = /^profile\s+(.+)$/.exec(section);
  return match?.[1]?.trim() || undefined;
}

function discoverGcloudProject(env: NodeJS.ProcessEnv, homeDir: string): string | undefined {
  const fromEnv = env.GOOGLE_CLOUD_PROJECT?.trim() || env.GCLOUD_PROJECT?.trim();
  if (fromEnv) return fromEnv;
  const configDir = resolveConfigPath(env.CLOUDSDK_CONFIG, homeDir) ?? join(homeDir, ".config", "gcloud");
  const active = readOptionalFile(join(configDir, "active_config"))?.trim() || "default";
  if (!/^[A-Za-z0-9_.-]+$/.test(active)) return undefined;
  const text = readOptionalFile(join(configDir, "configurations", `config_${active}`));
  if (!text) return undefined;
  return parseIni(text, GCLOUD_KEYS).get("core")?.get("project") || undefined;
}

function lookupDatabricksHost(profileName: string, env: NodeJS.ProcessEnv): string | undefined {
  return discoverDatabricksProfiles(env, homedir()).find((profile) => profile.name === profileName)?.host;
}

function resolveConfigPath(override: string | undefined, homeDir: string): string | undefined {
  const trimmed = override?.trim();
  if (!trimmed) return undefined;
  if (trimmed === "~") return homeDir;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) return join(homeDir, trimmed.slice(2));
  return trimmed;
}

function readOptionalFile(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/** Parse INI sections, retaining only `allowedKeys` so secrets are never collected. */
function parseIni(text: string, allowedKeys: ReadonlySet<string>): Map<string, Map<string, string>> {
  const sections = new Map<string, Map<string, string>>();
  let current: Map<string, string> | undefined;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const header = /^\[\s*([^\]]+?)\s*\](?:\s*[#;].*)?$/.exec(line);
    if (header?.[1]) {
      const name = header[1].trim();
      current = sections.get(name) ?? new Map<string, string>();
      sections.set(name, current);
      continue;
    }
    if (!current) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().toLowerCase();
    if (!allowedKeys.has(key)) continue;
    const value = line.slice(eq + 1).trim();
    if (value) current.set(key, value);
  }
  return sections;
}

function expandStringField(
  value: unknown,
  env: NodeJS.ProcessEnv,
  connectionId: string,
): { ok: true; value?: string } | { ok: false; error: string } {
  if (typeof value !== "string") return { ok: true, value: undefined };
  const expanded = expandConfig({ value }, env);
  if (!expanded.ok) return { ok: false, error: `${connectionId}: environment variables not set: ${expanded.missing.join(", ")}` };
  const trimmed = String(expanded.config.value ?? "").trim();
  return { ok: true, value: trimmed || undefined };
}

function hasNonEmptyString(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

async function runCli(
  runCommand: NonNullable<LoginDeps["runCommand"]>,
  command: string[],
  context: RunContext,
): Promise<CliOutcome> {
  if (context.signal?.aborted) return { status: "aborted" };
  try {
    const result = await runCommand(command, {
      cwd: context.cwd,
      env: context.env,
      signal: context.signal,
      timeoutMs: LOGIN_TIMEOUT_MS,
    });
    if (result.code === 0) return { status: "ok", stdout: result.stdout, stderr: result.stderr };
    if (context.signal?.aborted) return { status: "aborted" };
    const detail = (result.stderr || result.stdout).trim().slice(-2000);
    if (isMissingCommandResult(result.code, result.stderr)) return { status: "missing", detail };
    return { status: "failed", code: result.code, detail };
  } catch (error) {
    if (context.signal?.aborted || (error instanceof Error && error.name === "AbortError")) return { status: "aborted" };
    if (error instanceof Error && error.name === "TimeoutError") return { status: "timeout" };
    const message = error instanceof Error ? error.message : String(error);
    if (isMissingCommandError(error, message)) return { status: "missing", detail: message };
    return { status: "failed", code: -1, detail: message };
  }
}

function isMissingCommandError(error: unknown, message: string): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || /\benoent\b|executable not found|command not found|no such file/i.test(message);
}

function isMissingCommandResult(code: number, stderr: string): boolean {
  return code === 127 || code === 9009 || /is not recognized as an internal or external command|command not found/i.test(stderr);
}

function formatCliFailure(label: string, outcome: Extract<CliOutcome, { status: "aborted" | "timeout" | "failed" }>): string {
  switch (outcome.status) {
    case "aborted":
      return "Sign-in cancelled.";
    case "timeout":
      return "Sign-in timed out. Complete the browser prompt and try again.";
    case "failed":
      return outcome.detail ? `${label} failed: ${outcome.detail}` : `${label} failed with exit code ${outcome.code}.`;
  }
}

async function defaultRunCommand(
  command: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; signal?: AbortSignal; timeoutMs: number },
): Promise<CommandResult> {
  options.signal?.throwIfAborted();
  const timeoutSignal = AbortSignal.timeout(options.timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
  const spawnCommand = process.platform === "win32" ? win32Command(command) : command;
  const child = Bun.spawn(spawnCommand, {
    cwd: options.cwd,
    env: options.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    signal,
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (options.signal?.aborted) throw options.signal.reason ?? new DOMException("Aborted", "AbortError");
  if (timeoutSignal.aborted) throw new DOMException("Timed out", "TimeoutError");
  return { code, stdout, stderr };
}

function win32Command(command: string[]): string[] {
  const line = command.map((arg) => (/[\s"&|<>^()]/.test(arg) ? `"${arg.replace(/"/g, '""')}"` : arg)).join(" ");
  return ["cmd.exe", "/d", "/s", "/c", line.startsWith('"') && line.endsWith('"') ? `"${line}"` : line];
}

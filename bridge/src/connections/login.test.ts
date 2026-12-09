import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverLocalProfiles, loginConnection, type CommandResult, type LoginDeps } from "./login";
import type { RunContext } from "./runner";
import type { Connection, DriverResult } from "./types";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function makeTempHome(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "daisy-bloom-login-test-"));
  roots.push(root);
  return root;
}

function makeConnection(platform: Connection["platform"], config: Record<string, unknown> = {}): Connection {
  return { id: `${platform}-main`, platform, env: "dev", policy: "confirm-writes", config };
}

function makeContext(env: NodeJS.ProcessEnv = {}, signal?: AbortSignal): RunContext {
  return { cwd: tmpdir(), env, ...(signal ? { signal } : {}) };
}

test("discoverLocalProfiles parses Databricks, AWS, and gcloud configs without leaking secrets", async () => {
  const home = await makeTempHome();
  await writeFile(join(home, ".databrickscfg"), [
    "# comment",
    "[DEFAULT]",
    "host = https://default.cloud.databricks.com",
    "token = dapi-super-secret-token",
    "",
    "[analytics]",
    "host = https://analytics.azuredatabricks.net",
    "client_secret = top-secret-client",
    "password = never-return-me",
    "",
    "[no-host]",
    "token = dapi-also-secret",
  ].join("\n"));

  await mkdir(join(home, ".aws"), { recursive: true });
  await writeFile(join(home, ".aws", "config"), [
    "[default]",
    "region = us-east-1",
    "",
    "[profile data-dev]",
    "region = eu-west-1",
    "sso_start_url = https://corp.awsapps.com/start",
    "",
    "[profile sso-v2]",
    "sso_session = corp-sso",
    "region = eu-central-1",
    "",
    "[sso-session corp-sso]",
    "sso_start_url = https://corp.awsapps.com/start",
    "sso_region = eu-central-1",
  ].join("\n"));
  await writeFile(join(home, ".aws", "credentials"), [
    "[default]",
    "aws_access_key_id = AKIAFAKEKEY",
    "aws_secret_access_key = super-secret-aws-key",
  ].join("\n"));

  await mkdir(join(home, ".config", "gcloud", "configurations"), { recursive: true });
  await writeFile(join(home, ".config", "gcloud", "active_config"), "work\n");
  await writeFile(join(home, ".config", "gcloud", "configurations", "config_work"), [
    "[core]",
    "account = analyst@example.com",
    "project = acme-analytics-prod",
    "",
    "[compute]",
    "region = us-central1",
  ].join("\n"));

  const discovered = discoverLocalProfiles({}, home);
  expect(discovered).toEqual({
    databricksProfiles: [
      { name: "DEFAULT", host: "https://default.cloud.databricks.com" },
      { name: "analytics", host: "https://analytics.azuredatabricks.net" },
      { name: "no-host" },
    ],
    awsProfiles: [
      { name: "default", region: "us-east-1" },
      { name: "data-dev", sso: true, region: "eu-west-1" },
      { name: "sso-v2", sso: true, region: "eu-central-1" },
    ],
    gcloudProject: "acme-analytics-prod",
  });

  const serialized = JSON.stringify(discovered);
  expect(serialized).not.toContain("dapi-");
  expect(serialized).not.toContain("top-secret");
  expect(serialized).not.toContain("never-return-me");
  expect(serialized).not.toContain("AKIAFAKEKEY");
  expect(serialized).not.toContain("super-secret-aws-key");
});

test("discoverLocalProfiles respects env overrides and never throws on missing files", async () => {
  const home = await makeTempHome();
  const customDb = join(home, "custom-db.cfg");
  const customAws = join(home, "custom-aws.cfg");
  await writeFile(customDb, "[prod]\nhost = https://prod.databricks.com\n");
  await writeFile(customAws, "[profile staging]\nregion = ap-south-1\n");

  const withOverrides = discoverLocalProfiles({
    DATABRICKS_CONFIG_FILE: customDb,
    AWS_CONFIG_FILE: customAws,
    GOOGLE_CLOUD_PROJECT: "env-gcp-project",
    GCLOUD_PROJECT: "fallback-gcp-project",
  }, home);
  expect(withOverrides).toEqual({
    databricksProfiles: [{ name: "prod", host: "https://prod.databricks.com" }],
    awsProfiles: [{ name: "staging", region: "ap-south-1" }],
    gcloudProject: "env-gcp-project",
  });

  const customGcloud = join(home, "custom-gcloud");
  await mkdir(join(customGcloud, "configurations"), { recursive: true });
  await writeFile(join(customGcloud, "configurations", "config_default"), "[core]\nproject = from-cloudsdk-config\n");
  expect(discoverLocalProfiles({ CLOUDSDK_CONFIG: customGcloud }, home).gcloudProject).toBe("from-cloudsdk-config");
  expect(discoverLocalProfiles({ GCLOUD_PROJECT: "fallback-gcp-project", CLOUDSDK_CONFIG: customGcloud }, home).gcloudProject).toBe("fallback-gcp-project");

  const empty = discoverLocalProfiles({}, join(home, "does-not-exist"));
  expect(empty).toEqual({ databricksProfiles: [], awsProfiles: [] });
});

test("loginConnection: Databricks runs CLI login with host and profile, then tests connectivity", async () => {
  const home = await makeTempHome();
  const dbCfg = join(home, ".databrickscfg");
  await writeFile(dbCfg, "[dev]\nhost = https://dev.cloud.databricks.com\n");

  const commands: string[][] = [];
  const tested: Connection[] = [];
  const deps: LoginDeps = {
    runCommand: async (command): Promise<CommandResult> => {
      commands.push(command);
      return { code: 0, stdout: "ok", stderr: "" };
    },
    runDriver: async (connection): Promise<DriverResult> => {
      tested.push(connection);
      return { ok: true, data: { connected: true, user: "ada@example.com" } };
    },
  };

  const result = await loginConnection(
    makeConnection("databricks", { profile: "dev" }),
    makeContext({ DATABRICKS_CONFIG_FILE: dbCfg }),
    deps,
  );
  expect(result).toEqual({ ok: true, message: "Signed in to Databricks.", data: { connected: true, user: "ada@example.com" } });
  expect(commands).toEqual([["databricks", "auth", "login", "--host", "https://dev.cloud.databricks.com", "--profile", "dev"]]);
  expect(tested).toHaveLength(1);
});

test("loginConnection: Databricks falls back to external-browser when CLI is missing", async () => {
  const commands: string[][] = [];
  const tested: Connection[] = [];
  const deps: LoginDeps = {
    runCommand: async (command): Promise<CommandResult> => {
      commands.push(command);
      throw Object.assign(new Error("Executable not found in $PATH: databricks"), { code: "ENOENT" });
    },
    runDriver: async (connection): Promise<DriverResult> => {
      tested.push(connection);
      return { ok: true, data: { connected: true, host: connection.config.workspace_url } };
    },
  };

  const result = await loginConnection(
    makeConnection("databricks", { workspace_url: "https://adb-123.azuredatabricks.net" }),
    makeContext(),
    deps,
  );
  expect(commands).toEqual([["databricks", "auth", "login", "--host", "https://adb-123.azuredatabricks.net"]]);
  expect(tested[0]?.config.auth_type).toBe("external-browser");
  expect(result).toEqual({
    ok: true,
    message: "Signed in to Databricks.",
    data: { connected: true, host: "https://adb-123.azuredatabricks.net" },
  });
});

test("loginConnection: Databricks with auth_type external-browser runs driver test directly", async () => {
  let cliCalled = false;
  let driverCalled = false;
  const deps: LoginDeps = {
    runCommand: async (): Promise<CommandResult> => {
      cliCalled = true;
      return { code: 0, stdout: "", stderr: "" };
    },
    runDriver: async (): Promise<DriverResult> => {
      driverCalled = true;
      return { ok: true, data: { connected: true } };
    },
  };

  const result = await loginConnection(
    makeConnection("databricks", { workspace_url: "https://ws.databricks.com", auth_type: "external-browser" }),
    makeContext(),
    deps,
  );
  expect(cliCalled).toBe(false);
  expect(driverCalled).toBe(true);
  expect(result).toEqual({ ok: true, message: "Signed in to Databricks.", data: { connected: true } });
});

test("loginConnection: BigQuery runs gcloud auth application-default login and reports missing CLI", async () => {
  const commands: string[][] = [];
  const okDeps: LoginDeps = {
    runCommand: async (command): Promise<CommandResult> => {
      commands.push(command);
      return { code: 0, stdout: "", stderr: "" };
    },
    runDriver: async (): Promise<DriverResult> => ({ ok: true, data: { connected: true, project: "acme-bi" } }),
  };

  const ok = await loginConnection(makeConnection("bigquery", { project_id: "acme-bi" }), makeContext(), okDeps);
  expect(commands).toEqual([["gcloud", "auth", "application-default", "login"]]);
  expect(ok).toEqual({ ok: true, message: "Signed in to Google Cloud.", data: { connected: true, project: "acme-bi" } });

  const missingDeps: LoginDeps = {
    runCommand: async (): Promise<CommandResult> => {
      throw Object.assign(new Error("spawn gcloud ENOENT"), { code: "ENOENT" });
    },
    runDriver: async (): Promise<DriverResult> => {
      throw new Error("must not run");
    },
  };
  const missing = await loginConnection(makeConnection("bigquery"), makeContext(), missingDeps);
  expect(missing.ok).toBe(false);
  if (!missing.ok) expect(missing.error).toContain("Google Cloud CLI");

  const failed = await loginConnection(makeConnection("bigquery"), makeContext(), {
    runCommand: async (): Promise<CommandResult> => ({ code: 1, stdout: "", stderr: "browser closed" }),
    runDriver: async (): Promise<DriverResult> => {
      throw new Error("must not run");
    },
  });
  expect(failed).toEqual({ ok: false, error: "gcloud auth application-default login failed: browser closed" });
});

test("loginConnection: S3 runs aws sso login when aws_profile is set and expands env vars", async () => {
  const commands: string[][] = [];
  const deps: LoginDeps = {
    runCommand: async (command): Promise<CommandResult> => {
      commands.push(command);
      return { code: 0, stdout: "", stderr: "" };
    },
    runDriver: async (): Promise<DriverResult> => ({ ok: true, data: { connected: true, account: "123456789012" } }),
  };

  const withProfile = await loginConnection(
    makeConnection("s3", { aws_profile: "${MY_AWS_PROFILE}" }),
    makeContext({ MY_AWS_PROFILE: "data-dev" }),
    deps,
  );
  expect(commands).toEqual([["aws", "sso", "login", "--profile", "data-dev"]]);
  expect(withProfile).toEqual({ ok: true, message: "Signed in to AWS.", data: { connected: true, account: "123456789012" } });

  const missingEnv = await loginConnection(makeConnection("s3", { aws_profile: "${MISSING_PROFILE}" }), makeContext({}), deps);
  expect(missingEnv).toEqual({ ok: false, error: "s3-main: environment variables not set: MISSING_PROFILE" });

  const missingAws = await loginConnection(makeConnection("s3", { aws_profile: "data-dev" }), makeContext(), {
    runCommand: async (): Promise<CommandResult> => {
      throw Object.assign(new Error("spawn aws ENOENT"), { code: "ENOENT" });
    },
    runDriver: async (): Promise<DriverResult> => {
      throw new Error("must not run");
    },
  });
  expect(missingAws.ok).toBe(false);
  if (!missingAws.ok) expect(missingAws.error).toContain("AWS CLI");

  commands.length = 0;
  const withoutProfile = await loginConnection(makeConnection("s3", { bucket: "raw-data" }), makeContext(), deps);
  expect(commands).toEqual([]);
  expect(withoutProfile.ok).toBe(true);
});

test("loginConnection: Snowflake and Postgres run driver test directly and propagate failures", async () => {
  const seen: string[] = [];
  const deps: LoginDeps = {
    runCommand: async (): Promise<CommandResult> => {
      throw new Error("CLI must not run");
    },
    runDriver: async (connection): Promise<DriverResult> => {
      seen.push(connection.platform);
      if (connection.config.fail) return { ok: false, error: "connection refused" };
      return { ok: true, data: { connected: true } };
    },
  };

  const sf = await loginConnection(makeConnection("snowflake", { account_id: "xy12345" }), makeContext(), deps);
  expect(sf).toEqual({ ok: true, message: "Signed in to Snowflake.", data: { connected: true } });

  const pg = await loginConnection(makeConnection("postgres", { host_port: "localhost:5432" }), makeContext(), deps);
  expect(pg).toEqual({ ok: true, message: "Connected.", data: { connected: true } });

  const pgFail = await loginConnection(makeConnection("postgres", { fail: true }), makeContext(), deps);
  expect(pgFail).toEqual({ ok: false, error: "connection refused" });
  expect(seen).toEqual(["snowflake", "postgres", "postgres"]);
});

// Config fields adapted from DataHub (https://github.com/datahub-project/datahub), Apache License 2.0,
// (c) 2015 LinkedIn Corp.:
// datahub-web-react/src/app/ingestV2/source/builder/RecipeForm/ and
// metadata-ingestion/src/datahub/ingestion/source/ (specific files below).
// Modified for Daisy Bloom: describe connection options without ingestion or form dependencies.

// The platforms a connection can name, with their drivers and config fields. A driver unit adds
// its platform here and its driver file under `drivers/` (Python files also go in `runner.ts`'s
// `PYTHON_SOURCES`); nothing else changes.

import type { Catalog, Connection, ConnectionSummary, PlatformSpec } from "./types";

export const CATALOG: Catalog = {
  airflow: {
    label: "Apache Airflow",
    driver: { kind: "ts", load: async () => (await import("./drivers/airflow")).airflowDriver },
    fields: [
      { name: "base_url", label: "Base URL", required: true, placeholder: "https://…" },
      { name: "api_version", label: "API version" },
      { name: "username", label: "Username" },
      { name: "password", label: "Password", secret: true },
      { name: "token", label: "Access token", secret: true },
      { name: "headers", label: "HTTP headers", secret: true },
      { name: "timeout_ms", label: "Timeout (ms)" },
    ],
    dryRun: true,
  },
  mcp: {
    label: "MCP Server",
    driver: { kind: "ts", load: async () => (await import("./drivers/mcp")).mcpDriver },
    fields: [
      { name: "transport", label: "Transport" },
      { name: "command", label: "Command" },
      { name: "args", label: "Arguments", secret: true },
      { name: "env", label: "Environment variables", secret: true },
      { name: "cwd", label: "Working directory" },
      { name: "url", label: "Server URL" },
      { name: "token", label: "Access token", secret: true },
      { name: "headers", label: "HTTP headers", secret: true },
      { name: "timeout_ms", label: "Timeout (ms)" },
      { name: "read_tools", label: "Read-only tools" },
    ],
    dryRun: false,
  },
  // DataHub `RecipeForm/postgres.ts`, plus `sqlalchemy_uri` and `options` from its `sql_config.py`.
  postgres: {
    label: "PostgreSQL",
    driver: { kind: "python", script: "postgres.py", deps: ["sqlalchemy>=2,<3", "psycopg[binary]>=3.1,<4", "sqlparse>=0.5,<0.7", "pyarrow>=14,<27"] },
    fields: [
      { name: "host_port", label: "Host and port", placeholder: "db.example.com:5432" },
      { name: "database", label: "Database" },
      { name: "username", label: "Username" },
      { name: "password", label: "Password", secret: true },
      { name: "sqlalchemy_uri", label: "SQLAlchemy URI", secret: true },
      { name: "options", label: "Driver options", secret: true },
    ],
    dryRun: true,
  },
  // DataHub `dbt/dbt_core.py` (`DBTCoreConfig`), for the local dbt CLI instead of artifact paths.
  dbt: {
    label: "dbt Core",
    driver: { kind: "python", script: "dbt.py", deps: [] },
    fields: [{ name: "project_dir", label: "Project directory" }, { name: "profiles_dir", label: "Profiles directory" }, { name: "profile", label: "Profile" }, { name: "target", label: "Target" }, { name: "dbt_bin", label: "dbt executable" }],
    dryRun: true,
  },
  // DataHub `aws/aws_common.py` (`AwsConnectionConfig`), plus a default `bucket`.
  s3: {
    label: "Amazon S3",
    login: { label: "Sign in with AWS SSO", hint: "Uses the AWS CLI and the configured AWS profile." },
    driver: { kind: "python", script: "s3.py", deps: ["boto3>=1.28,<2", "pyarrow>=14,<27"] },
    fields: [
      { name: "aws_profile", label: "AWS profile" },
      { name: "aws_region", label: "AWS region" },
      { name: "aws_role", label: "AWS role", secret: true },
      { name: "aws_access_key_id", label: "Access key ID", secret: true },
      { name: "aws_secret_access_key", label: "Secret access key", secret: true },
      { name: "aws_session_token", label: "Session token", secret: true },
      { name: "aws_endpoint_url", label: "Endpoint URL" },
      { name: "bucket", label: "Bucket" },
      { name: "max_download_bytes", label: "Download limit (bytes)" },
    ],
    dryRun: true,
  },
  // DataHub `RecipeForm/snowflake.ts`, plus `database`, `schema`, `private_key_path`, `token`, `options`.
  snowflake: {
    label: "Snowflake",
    login: { label: "Sign in to Snowflake", hint: "Opens a browser when using external browser authentication." },
    driver: { kind: "python", script: "snowflake_driver.py", deps: ["sqlalchemy>=2,<3", "snowflake-sqlalchemy>=1.6,<3", "sqlparse>=0.5,<0.7", "pyarrow>=14,<27"] },
    fields: [
      { name: "account_id", label: "Account ID", required: true },
      { name: "username", label: "Username" },
      { name: "authentication_type", label: "Authentication type" },
      { name: "warehouse", label: "Warehouse" },
      { name: "role", label: "Role" },
      { name: "database", label: "Database" },
      { name: "schema", label: "Schema" },
      { name: "password", label: "Password", secret: true },
      { name: "private_key_path", label: "Private key path" },
      { name: "private_key", label: "Private key", secret: true },
      { name: "private_key_password", label: "Private key password", secret: true },
      { name: "token", label: "Access token", secret: true },
      { name: "options", label: "Driver options", secret: true },
    ],
    dryRun: true,
  },
  // DataHub `bigquery_v2/bigquery_config.py`; credentials are the person's `gcloud` Application Default Credentials.
  bigquery: {
    label: "BigQuery",
    login: { label: "Sign in with Google", hint: "Uses gcloud Application Default Credentials." },
    driver: { kind: "python", script: "bigquery.py", deps: ["google-cloud-bigquery>=3,<4", "sqlalchemy>=2,<3", "sqlparse>=0.5,<0.7", "pyarrow>=14,<27"] },
    fields: [{ name: "project_id", label: "Project ID" }, { name: "location", label: "Location" }, { name: "maximum_bytes_billed", label: "Maximum bytes billed" }],
    dryRun: true,
  },
  // DataHub `RecipeForm/unity_catalog.tsx`, plus `profile`, `auth_type`, `catalog`, `schema`, `options`.
  databricks: {
    label: "Databricks",
    login: { label: "Sign in to Databricks", hint: "Uses browser authentication or a Databricks CLI profile." },
    driver: { kind: "python", script: "databricks_driver.py", deps: ["sqlalchemy>=2,<3", "databricks-sqlalchemy>=2,<3", "databricks-sdk>=0.20,<1", "sqlparse>=0.5,<0.7", "pyarrow>=14,<27"] },
    fields: [
      { name: "workspace_url", label: "Workspace URL", placeholder: "https://…" },
      { name: "profile", label: "Profile" },
      { name: "auth_type", label: "Authentication type" },
      { name: "warehouse_id", label: "SQL warehouse ID" },
      { name: "catalog", label: "Catalog" },
      { name: "schema", label: "Schema" },
      { name: "token", label: "Access token", secret: true },
      { name: "client_id", label: "Client ID" },
      { name: "client_secret", label: "Client secret", secret: true },
      { name: "options", label: "Driver options", secret: true },
    ],
    dryRun: true,
  },
};

/** The config problems that stop a connection's driver from running: missing required fields. */
export function validateConfig(spec: PlatformSpec, config: Record<string, unknown>): string[] {
  return spec.fields
    .filter(({ name, required }) => {
      const value = config[name];
      return required && (typeof value !== "string" || !value.trim());
    })
    .map((field) => `Missing config.${field.name}`);
}

/** Extract a display target without URL credentials, paths, or query parameters. */
export function connectionTarget({ platform, config }: Connection): string | undefined {
  const value = (key: string) => {
    const raw = config[key];
    return typeof raw === "string" ? raw.trim() || undefined : undefined;
  };
  const host = (key: string) => connectionHost(value(key));
  switch (platform) {
    case "airflow": return host("base_url");
    case "bigquery": return value("project_id");
    case "databricks": return host("workspace_url") ?? value("profile");
    case "dbt": return value("profile") ?? value("project_dir");
    case "mcp": return host("url") ?? value("command");
    case "postgres": return host("host_port") ?? host("sqlalchemy_uri");
    case "s3": return value("bucket")?.match(/^(?:s3:\/\/)?([\w.-]+)(?:\/|$)/)?.[1] ?? value("aws_profile");
    case "snowflake": return host("account_id");
  }
}

/** Check whether a credential slot contains a value, including a reference or structured config. */
export function hasConnectionSecret(value: unknown): boolean {
  if (typeof value === "string") return value.trim() !== "";
  if (value !== null && typeof value === "object") return Object.keys(value).length > 0;
  return value != null;
}

/** Endpoint values with embedded credentials or query parameters are treated as secrets in Settings. */
export function connectionFieldHasUrlCredentials(name: string, value: unknown): boolean {
  return ["base_url", "workspace_url", "url", "aws_endpoint_url", "account_id", "host_port", "bucket"].includes(name)
    && typeof value === "string" && /[@?#]/.test(value);
}

/** Show only the host portion of a URL or bare host and port. */
export function connectionHost(value: string | undefined): string | undefined {
  if (!value) return undefined;
  if (/^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(value)) return value;
  const url = URL.parse(value.includes("://") ? value : `https://${value}`);
  return url?.host || undefined;
}

export function summarize(connection: Connection, catalog: Catalog = CATALOG): ConnectionSummary {
  const spec = catalog[connection.platform];
  const capabilities = !spec
    ? []
    : ["test", "inspect", "pull", ...(connection.policy === "read-only" ? [] : ["push"]), ...(spec.dryRun ? ["dry_run"] : [])];
  const { id, platform, stage, env, policy, policy_note } = connection;
  return { id, platform, ...(stage ? { stage } : {}), env, policy, ...(policy_note ? { policy_note } : {}), capabilities };
}

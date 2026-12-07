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
      { name: "base_url", required: true },
      { name: "api_version" },
      { name: "username" },
      { name: "password", secret: true },
      { name: "token", secret: true },
      { name: "headers" },
      { name: "timeout_ms" },
    ],
    dryRun: true,
  },
  mcp: {
    label: "MCP Server",
    driver: { kind: "ts", load: async () => (await import("./drivers/mcp")).mcpDriver },
    fields: [
      { name: "transport" },
      { name: "command" },
      { name: "args" },
      { name: "env" },
      { name: "cwd" },
      { name: "url" },
      { name: "token", secret: true },
      { name: "headers" },
      { name: "timeout_ms" },
      { name: "read_tools" },
    ],
    dryRun: false,
  },
  // DataHub `RecipeForm/postgres.ts`, plus `sqlalchemy_uri` and `options` from its `sql_config.py`.
  postgres: {
    label: "PostgreSQL",
    driver: { kind: "python", script: "postgres.py", deps: ["sqlalchemy>=2,<3", "psycopg[binary]>=3.1,<4", "sqlparse>=0.5,<0.7", "pyarrow>=14,<27"] },
    fields: [
      { name: "host_port" },
      { name: "database" },
      { name: "username" },
      { name: "password", secret: true },
      { name: "sqlalchemy_uri", secret: true },
      { name: "options" },
    ],
    dryRun: true,
  },
  // DataHub `dbt/dbt_core.py` (`DBTCoreConfig`), for the local dbt CLI instead of artifact paths.
  dbt: {
    label: "dbt Core",
    driver: { kind: "python", script: "dbt.py", deps: [] },
    fields: [{ name: "project_dir" }, { name: "profiles_dir" }, { name: "profile" }, { name: "target" }, { name: "dbt_bin" }],
    dryRun: true,
  },
  // DataHub `aws/aws_common.py` (`AwsConnectionConfig`), plus a default `bucket`.
  s3: {
    label: "Amazon S3",
    driver: { kind: "python", script: "s3.py", deps: ["boto3>=1.28,<2", "pyarrow>=14,<27"] },
    fields: [
      { name: "aws_profile" },
      { name: "aws_region" },
      { name: "aws_role" },
      { name: "aws_access_key_id" },
      { name: "aws_secret_access_key", secret: true },
      { name: "aws_session_token", secret: true },
      { name: "aws_endpoint_url" },
      { name: "bucket" },
      { name: "max_download_bytes" },
    ],
    dryRun: true,
  },
  // DataHub `RecipeForm/snowflake.ts`, plus `database`, `schema`, `private_key_path`, `token`, `options`.
  snowflake: {
    label: "Snowflake",
    driver: { kind: "python", script: "snowflake_driver.py", deps: ["sqlalchemy>=2,<3", "snowflake-sqlalchemy>=1.6,<3", "sqlparse>=0.5,<0.7", "pyarrow>=14,<27"] },
    fields: [
      { name: "account_id", required: true },
      { name: "username" },
      { name: "authentication_type" },
      { name: "warehouse" },
      { name: "role" },
      { name: "database" },
      { name: "schema" },
      { name: "password", secret: true },
      { name: "private_key_path" },
      { name: "private_key", secret: true },
      { name: "private_key_password", secret: true },
      { name: "token", secret: true },
      { name: "options" },
    ],
    dryRun: true,
  },
  // DataHub `bigquery_v2/bigquery_config.py`; credentials are the person's `gcloud` Application Default Credentials.
  bigquery: {
    label: "BigQuery",
    driver: { kind: "python", script: "bigquery.py", deps: ["google-cloud-bigquery>=3,<4", "sqlalchemy>=2,<3", "sqlparse>=0.5,<0.7", "pyarrow>=14,<27"] },
    fields: [{ name: "project_id" }, { name: "location" }, { name: "maximum_bytes_billed" }],
    dryRun: true,
  },
  // DataHub `RecipeForm/unity_catalog.tsx`, plus `profile`, `auth_type`, `catalog`, `schema`, `options`.
  databricks: {
    label: "Databricks",
    driver: { kind: "python", script: "databricks_driver.py", deps: ["sqlalchemy>=2,<3", "databricks-sqlalchemy>=2,<3", "databricks-sdk>=0.20,<1", "sqlparse>=0.5,<0.7", "pyarrow>=14,<27"] },
    fields: [
      { name: "workspace_url" },
      { name: "profile" },
      { name: "auth_type" },
      { name: "warehouse_id" },
      { name: "catalog" },
      { name: "schema" },
      { name: "token", secret: true },
      { name: "client_id" },
      { name: "client_secret", secret: true },
      { name: "options" },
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

export function summarize(connection: Connection, catalog: Catalog = CATALOG): ConnectionSummary {
  const spec = catalog[connection.platform];
  const capabilities = !spec
    ? []
    : ["test", "inspect", "pull", ...(connection.policy === "read-only" ? [] : ["push"]), ...(spec.dryRun ? ["dry_run"] : [])];
  const { id, platform, stage, env, policy, policy_note } = connection;
  return { id, platform, ...(stage ? { stage } : {}), env, policy, ...(policy_note ? { policy_note } : {}), capabilities };
}

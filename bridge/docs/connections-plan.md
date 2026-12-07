# Platform Connections & Agent Layer — Plan (v1 Headless)

Add a local-first platform connection registry and unified agent layer to `bridge/` so Pi agents can inspect, pull data from, and push changes to organizational data platforms across the full data lifecycle—using each engineer's own credentials, with zero UI and zero Rust edits in v1.

## Goals & Boundaries

- **Headless v1:** Config-file + CLI (`daisy-bloom connections ...`) + bridge HTTP routes + auto-injected Pi extension. No UI in v1 (`plugins/connections/` deferred to v2).
- **Zero Rust edits:** Everything lives under `bridge/` (plus a small skill update in `skills/daisy-bloom/SKILL.md`), following the exact pattern of `bridge/src/browser/`.
- **Engineer's own credentials:** Local SSO (`externalbrowser`, `gcloud` ADC, `aws sso` / `AWS_PROFILE`, `~/.databrickscfg`, `~/.dbt/profiles.yml`), key-file paths, or `${ENV_VAR}` references. Never store plaintext secrets in repo files.
- **Maximize reuse from DataHub (Apache 2.0):** Lift connection, auth, probe, schema-query, and data-reader logic from DataHub's `metadata-ingestion` and `RecipeForm/*.ts`—stripping out `MetadataChangeProposal`, Avro, GMS emitters, and telemetry.
- **Full read & write with safety gates:** `read-only`, `confirm-writes` (default, using Pi's native `ctx.ui.confirm` modal), and `full` policies, plus `dry_run` (`EXPLAIN` / plan) and audit logging.

---

## 1. DataHub Reuse Map (8 Initial Platforms)

DataHub Python paths below are relative to `metadata-ingestion/src/datahub/ingestion/source/`. `RecipeForm/` is under `datahub-web-react/src/app/ingestV2/source/builder/`.

The plan first listed more DataHub files than the drivers needed. "Ported" is what the code adapts (each driver's header names its files); "Left out" was listed here and deliberately not ported.

| Platform | Ported from DataHub | Left out | Added for Daisy Bloom agent layer |
| --- | --- | --- | --- |
| **Snowflake** | `snowflake/{snowflake_config.py, snowflake_connection.py}` + `RecipeForm/snowflake.ts` | `oauth_config.py`, `oauth_generator.py` (OAuth token generator), `snowflake_probe.py`, `snowflake_queries.py`, `snowflake_data_reader.py` (the shared SQLAlchemy driver covers them) | `externalbrowser` SSO default, `pull` to Parquet/CSV, `push` (`EXPLAIN` dry-run + DDL/DML) |
| **Postgres** | `sql/{sql_config.py, sqlalchemy_uri.py, sqlalchemy_probe.py, sqlalchemy_data_reader.py}` (in `sql_base.py`) + `sql/postgres/{source.py, query.py}` + `RecipeForm/postgres.ts` | `sql/rds_iam.py` (RDS IAM auth) | `pull` to Parquet/CSV, `push` (`EXPLAIN` dry-run + DDL/DML); shared SQLAlchemy base unlocks Redshift/MySQL/Trino/MSSQL later |
| **BigQuery** | `bigquery_v2/{bigquery_config.py, bigquery_connection.py, bigquery_test_connection.py}` | `bigquery_probe.py`, `bigquery_queries.py`, `bigquery_data_reader.py`, `RecipeForm/bigquery.ts`; service-account and WIF config | Local `gcloud` ADC auth, `pull` with `dry_run` bytes estimate + Parquet export, `push` (DDL/DML) |
| **Databricks** | `unity/{config.py, connection.py}` + `RecipeForm/unity_catalog.tsx` | `azure_auth_config.py`, `connection_test.py`, `unity_probe.py`, `proxy.py` (auth is the Databricks SDK's own) | Local `~/.databrickscfg` / OAuth U2M, SQL Warehouse execution (`databricks-sqlalchemy`), job trigger/status |
| **dbt** | `dbt/{dbt_common.py, dbt_core.py, dbt_artifacts.py}` | `dbt_cloud.py`, `RecipeForm/dbt_cloud.tsx` (dbt Cloud) | Local `dbt` CLI execution (`inspect` manifest/models, `pull` compiled SQL/run results, `push` `dbt run`/`test`/`build` with `--select`) |
| **S3** | `s3/{config.py, s3_probe.py}` + `aws/aws_common.py` (STS, profiles, role assumption) | Path specs, profiling, the probe framework | `inspect` (buckets/prefixes/Parquet schema), `pull` (download/sample), `push` (upload/copy/delete with confirm) |
| **Airflow** | *(DataHub only has an Airflow-side listener in `metadata-ingestion-modules/airflow-plugin`, not a client)* | — | Clean REST API v1/v2 driver in TS (`inspect` DAGs/tasks/runs, `pull` task logs/XCom/history, `push` trigger/pause/clear DAG run) |
| **MCP** | *(Not in DataHub)* | — | Native MCP client driver in TS (stdio or Streamable HTTP) wrapping any MCP server under the same connection registry & policy layer |

Adapted modules carry Apache 2.0 attribution headers; `THIRD_PARTY_NOTICES.md` lists them.

---

## 2. File Layout (`bridge/`)

```text
bridge/src/connections/
├── types.ts                # Connection, PlatformId, Env, Policy, DriverResult, Tool payloads
├── catalog.ts              # Platform schemas & config validation (ported from DataHub RecipeForm)
├── store.ts                # Load/merge global + .daisy-bloom/connections.json, ${ENV_VAR} expansion
├── policy.ts               # Explicit policy state machine: Allow | Deny | RequireConfirm (+ audit log)
├── routes.ts               # /api/pi/connections* routes + per-session agent token (mirrors browser/routes.ts)
├── extension.ts            # Auto-injected Pi extension (4 tools + ctx.ui.confirm gate)
├── runner.ts               # Dispatches to Python (uv) runner, TS REST runner, or MCP runner
├── drivers/
│   ├── airflow.ts          # Airflow REST API v1/v2 driver
│   ├── mcp.ts              # Generic MCP (stdio / streamable-HTTP) driver
│   └── python/
│       ├── protocol.py     # JSON-over-stdin/stdout envelope: { op: test|inspect|pull|push, config, args }
│       ├── base.py         # Shared row serializer, Parquet/CSV spiller, row/byte caps
│       ├── sql_base.py     # Shared SQLAlchemy / EXPLAIN / schema introspection (adapted from DataHub sql/)
│       ├── snowflake.py    # Adapted from DataHub snowflake/
│       ├── postgres.py     # Adapted from DataHub sql/postgres/
│       ├── bigquery.py     # Adapted from DataHub bigquery_v2/
│       ├── databricks.py   # Adapted from DataHub unity/ + databricks-sql-connector
│       ├── dbt.py          # Adapted from DataHub dbt/ + local dbt CLI runner
│       └── s3.py           # Adapted from DataHub s3/ + aws/aws_common.py
```

### Touchpoints in existing files

1. `bridge/src/server.ts` — mount `connections.routes` and allow `connections.isAgentRequest(url)` alongside `browser`.
2. `bridge/src/pi/rune-env.ts` — auto-pass `--extension <connections/extension.ts>` and `connections.agentEnv(sessionID)` to `pi --mode rpc` (same pattern as `browser/extension.ts`).
3. `bridge/src/cli.ts` — add `daisy-bloom connections list|test|inspect|pull|push` subcommands.
4. `skills/daisy-bloom/SKILL.md` — document the 4 platform tools and safe usage guidelines.

---

## 3. Config & Policy Model

- **Locations:**
  - Global: `<stateDirectory>/connections.json` (overrideable via `DAISY_BLOOM_CONNECTIONS`)
  - Project-local: `<cwd>/.daisy-bloom/connections.json` (merged by `id` on top of global)
- **Connection entry:**
  ```json
  {
    "id": "warehouse-dev",
    "platform": "snowflake",
    "stage": "warehouse",
    "env": "dev",
    "policy": "confirm-writes",
    "config": {
      "account_id": "${SNOWFLAKE_ACCOUNT}",
      "warehouse": "DEV_WH",
      "role": "ANALYST",
      "authentication_type": "EXTERNAL_BROWSER_AUTHENTICATOR"
    }
  }
  ```
- **Policies:**
  - `read-only` — `push` denied before invoking the driver.
  - `confirm-writes` (default) — `push` runs `dry_run` when supported, then prompts via Pi's `ctx.ui.confirm(...)` (renders a native approval modal in Daisy Bloom showing connection ID, `env` badge, and exact SQL/action).
  - `full` — executes directly.
  - Every executed `push` appends a redacted audit record to `<stateDirectory>/connections-audit.jsonl` (timestamp, session ID, connection ID, env, action, summary—never secrets).

---

## 4. Python Driver Execution (`uv`)

Each Python driver is invoked by `runner.ts` via:

```sh
uv run --quiet --with <platform-deps> bridge/src/connections/drivers/python/<platform>.py
```

- `uv` caches each platform's isolated environment automatically after first run, avoiding conflicts between `snowflake-connector-python`, `google-cloud-bigquery`, `databricks-sql-connector`, `dbt-core`, `boto3`, and `psycopg`.
- Request/response uses a single JSON envelope over stdin/stdout (`{ op, config, args }` -> `{ ok, data, error }`).
- Large `pull` results spill to `<workspace>/.daisy-bloom/data/<conn>-<ts>.parquet` (or `.csv`) via `pyarrow` and return `{ file, row_count, columns, preview_rows }` so chat context stays small.

---

## 5. Agent Layer (`extension.ts`)

Four tools registered in every Pi session:

1. `connections_list()` — returns configured connections (`id`, `platform`, `stage`, `env`, `policy`, `capabilities`).
2. `platform_inspect({ connection, target?, limit? })` — lists/describes databases, schemas, tables, columns, DDL, dbt models, Airflow DAGs, S3 prefixes, or MCP tools.
3. `platform_pull({ connection, query?, resource?, limit?, output_file? })` — runs read-only SQL, fetches logs/runs/artifacts, reads S3 objects, or invokes read-only MCP tools.
4. `platform_push({ connection, action, payload, dry_run? })` — runs DDL/DML, triggers Airflow DAGs, runs `dbt build/run/test`, writes S3 objects, or invokes mutating MCP tools (policy-gated).

---

## 6. Execution Work Units

1. **WU1 — Core plumbing:** `types.ts`, `catalog.ts`, `store.ts`, `policy.ts`, `runner.ts`, `routes.ts`, `extension.ts`, wiring in `server.ts`, `pi/rune-env.ts`, `cli.ts`, and `bun test` coverage.
2. **WU2 — Python protocol + SQL base + Postgres:** `protocol.py`, `base.py`, `sql_base.py`, `postgres.py` (validates `uv` runner, `test`/`inspect`/`pull`/Parquet spill/`push` + `confirm` modal end-to-end).
3. **WU3 — Cloud warehouses:** `snowflake.py`, `bigquery.py`, `databricks.py` (adapted from DataHub `snowflake/`, `bigquery_v2/`, `unity/`).
4. **WU4 — Storage & transform:** `s3.py` and `dbt.py` (adapted from DataHub `s3/`, `aws/`, `dbt/` + local `dbt` CLI).
5. **WU5 — Orchestration & extensibility:** `airflow.ts` (REST v1/v2) and `mcp.ts` (stdio/HTTP MCP client).
6. **WU6 — Skill & verification:** Update `skills/daisy-bloom/SKILL.md`, run `bun run typecheck`, `bun test`, and verify live in Daisy Bloom chat + `daisy-bloom connections` CLI.

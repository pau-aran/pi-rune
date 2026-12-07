# Adapted from DataHub (https://github.com/datahub-project/datahub), Apache License 2.0,
# (c) 2015 LinkedIn Corp.:
#   metadata-ingestion/src/datahub/ingestion/source/unity/connection.py (workspace client, SQL warehouse connection params)
#   metadata-ingestion/src/datahub/ingestion/source/unity/config.py
#   datahub-web-react/src/app/ingestV2/source/builder/RecipeForm/unity_catalog.tsx (fields)
# Modified for Daisy Bloom: a connection registry driver on databricks-sqlalchemy and databricks-sdk,
# signing in like the Databricks CLI, plus job trigger and status, without DataHub's Unity Catalog
# ingestion, lineage, usage or emitters.
"""Databricks: `SqlDriver` on a SQL warehouse, plus jobs.

Auth is the Databricks SDK's: `profile` (a `~/.databrickscfg` section), OAuth U2M (`databricks auth
login`, or `auth_type: "external-browser"`), `token`, or `client_id` + `client_secret`; the
environment's `DATABRICKS_*` variables also apply. Config: `workspace_url` (or the profile's host),
`warehouse_id` (needed for SQL), `catalog`, `schema`; `options` go to SQLAlchemy's `create_engine`.

- `inspect`: no target also lists catalogs; `jobs` lists jobs and `jobs/<job_id>` describes one;
  `catalog.schema.table` is described with `DESCRIBE TABLE`; schemas and tables otherwise come from
  `config.catalog`.
- `pull`: `resource: "runs/<run_id>"` is a job run's status. A SQL pull is one statement: the
  warehouse runs one statement per `execute` (a `BEGIN ... END` script counts as one, and the
  keyword check refuses it). Databricks has no read-only transactions, so the keyword check is only
  an early error and a read-only connection needs credentials granted only reads (`SELECT`, `USE`,
  `BROWSE`).
- `push`: action `sql`, or `run_job` with `{ job_id, job_parameters?, ... }` (its dry run shows the
  job without running it; the run starts and its `run_id` comes back without waiting).

Not `databricks.py`: run as a script, that name would shadow the `databricks` package.
"""

from itertools import islice
from typing import Any, Dict

from base import DEFAULT_LIST_LIMIT, DriverError, int_arg, json_value
from protocol import serve
from sql_base import SqlDriver, make_sqlalchemy_uri

RETRY_TIMEOUT_SECONDS = 30

# `JobsAPI.run_now` parameters a push may pass.
RUN_NOW_PARAMETERS = ("job_parameters", "notebook_params", "python_params", "python_named_params", "jar_params", "sql_params", "dbt_commands", "only")


class DatabricksDriver(SqlDriver):
    platform = "databricks"
    scheme = "databricks"

    def __init__(self, config: Dict[str, Any], connection: str, cwd: str) -> None:
        super().__init__(config, connection, cwd)
        self._workspace: Any = None

    @property
    def workspace(self) -> Any:
        if self._workspace is None:
            from databricks.sdk import WorkspaceClient
            from databricks.sdk.config import Config

            get = self.config.get
            try:
                config = Config(
                    host=get("workspace_url"),
                    profile=get("profile"),
                    auth_type=get("auth_type"),
                    token=get("token"),
                    client_id=get("client_id"),
                    client_secret=get("client_secret"),
                    # The SDK retries for 5 minutes by default: too long for a person waiting on a tool.
                    retry_timeout_seconds=RETRY_TIMEOUT_SECONDS,
                )
                self._workspace = WorkspaceClient(config=config)
            except (ValueError, TimeoutError) as error:
                raise DriverError(f"Databricks sign-in failed: {error}\nRun `databricks auth login --host <workspace_url>` or set config.profile.") from None
        return self._workspace

    def url(self) -> Any:
        warehouse_id = self.config.get("warehouse_id")
        if not warehouse_id:
            raise DriverError("SQL on Databricks needs config.warehouse_id")
        host = self.workspace.config.host.replace("https://", "").rstrip("/")
        query = {"http_path": f"/sql/1.0/warehouses/{warehouse_id}", "catalog": self.config.get("catalog"), "schema": self.config.get("schema")}
        return make_sqlalchemy_uri(self.scheme, "token", None, host, None, query)

    def engine_options(self) -> Dict[str, Any]:
        options = super().engine_options()
        # The SDK signs every request and refreshes its tokens (DataHub `get_sql_connection_params`).
        connect_args = {"credentials_provider": lambda: self.workspace.config.authenticate, **(options.get("connect_args") or {})}
        return {**options, "connect_args": connect_args}

    def test(self, args: Dict[str, Any]) -> Any:
        user = self.workspace.current_user.me()
        result = {"connected": True, "host": self.workspace.config.host, "user": user.user_name}
        return {**result, **super().test(args)} if self.config.get("warehouse_id") else result

    def inspect(self, args: Dict[str, Any]) -> Any:
        limit = int_arg(args, "limit", DEFAULT_LIST_LIMIT)
        target = str(args.get("target") or "")
        if target == "jobs":
            return {"jobs": [{"job_id": job.job_id, "name": job.settings.name if job.settings else None} for job in islice(self.workspace.jobs.list(), limit)]}
        if target.startswith("jobs/"):
            job = numeric_id(target[len("jobs/"):], "job")
            return json_value(self.workspace.jobs.get(job).as_dict())
        if target.count(".") == 2:
            with self.engine.connect() as conn:
                rows = conn.exec_driver_sql(f"DESCRIBE TABLE {quote_name(target)}").fetchall()
            return {"table": target, "columns": [{"name": row[0], "type": row[1], "comment": row[2]} for row in rows if row[0] and not row[0].startswith("#")]}
        if target:
            return super().inspect(args)
        result = super().inspect(args) if self.config.get("catalog") else {}
        with self.engine.connect() as conn:
            catalogs = [row[0] for row in conn.exec_driver_sql("SHOW CATALOGS").fetchall()]
        return {"catalogs": catalogs[:limit], **result}

    def pull(self, args: Dict[str, Any]) -> Any:
        resource = str(args.get("resource") or "")
        if not args.get("query") and resource.startswith("runs/"):
            run = numeric_id(resource[len("runs/"):], "run")
            return json_value(self.workspace.jobs.get_run(run).as_dict())
        return super().pull(args)

    def push(self, args: Dict[str, Any]) -> Any:
        if args.get("action") != "run_job":
            if args.get("action") != "sql":
                raise DriverError(f'databricks push supports the actions "sql" and "run_job" (got {args.get("action")!r})')
            return super().push(args)
        payload = args.get("payload")
        if not isinstance(payload, dict) or "job_id" not in payload:
            raise DriverError('push "run_job" needs { "job_id": ..., "job_parameters"?: {...} } as payload')
        parameters = {name: payload[name] for name in RUN_NOW_PARAMETERS if name in payload}
        wanted = numeric_id(payload["job_id"], "job")
        job = self.workspace.jobs.get(wanted)
        if args.get("dry_run"):
            tasks = [task.task_key for task in (job.settings.tasks or [])] if job.settings else []
            name = job.settings.name if job.settings else None
            return {"dry_run": True, "job_id": job.job_id, "name": name, "tasks": tasks, "parameters": parameters}
        started = self.workspace.jobs.run_now(job_id=job.job_id, **parameters)
        return {"job_id": job.job_id, "run_id": started.response.run_id, "status": f"runs/{started.response.run_id}"}


def numeric_id(value: Any, kind: str) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        raise DriverError(f"Not a {kind} id: {value!r}") from None


def quote_name(name: str) -> str:
    """`catalog.schema.table` with each part in backticks."""
    return ".".join("`" + part.replace("`", "``") + "`" for part in name.split("."))


if __name__ == "__main__":
    serve(DatabricksDriver)

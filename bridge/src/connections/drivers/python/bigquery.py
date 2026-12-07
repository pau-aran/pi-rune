# Adapted from DataHub (https://github.com/datahub-project/datahub), Apache License 2.0,
# (c) 2015 LinkedIn Corp.:
#   metadata-ingestion/src/datahub/ingestion/source/bigquery_v2/bigquery_connection.py (client, Application Default Credentials)
#   metadata-ingestion/src/datahub/ingestion/source/bigquery_v2/bigquery_test_connection.py (connectivity test)
#   metadata-ingestion/src/datahub/ingestion/source/bigquery_v2/bigquery_config.py
# Modified for Daisy Bloom: a connection registry driver on google-cloud-bigquery with the person's
# `gcloud` Application Default Credentials, without DataHub's service-account and WIF config,
# lineage, usage or emitters.
"""BigQuery on google-cloud-bigquery, signed in with Application Default Credentials
(`gcloud auth application-default login`, or `GOOGLE_APPLICATION_CREDENTIALS`).

Config: `project_id` (default: the credentials' project), `location`, `maximum_bytes_billed`
(every query job fails rather than bill more; default 10 GiB).

BigQuery's own dry run is the read-only boundary of a pull: its `statement_type` must be `SELECT`
(a multi-statement script is `SCRIPT`). The keyword check before it is only an early error; a
read-only connection needs credentials granted only reads (e.g. BigQuery Data Viewer and Job User).

- `inspect`: no target lists datasets; `dataset` lists its tables; `dataset.table` or
  `project.dataset.table` describes one (schema, partitioning, clustering, view SQL).
- `pull`: `query` is dry-run first, must be a `SELECT`, and the answer carries its
  `estimated_bytes_processed`; `resource` (a table) reads rows without a query job.
- `push`: action `sql`. The dry run is BigQuery's own (statement type and bytes estimate). The
  statements run one job each: BigQuery has no transaction around them, so a failure says which ran.
"""

from typing import Any, Dict, List, Optional

from base import DEFAULT_LIST_LIMIT, DEFAULT_PULL_LIMIT, Driver, DriverError, int_arg, table_result
from protocol import serve
from sql_base import SqlDriver, first_keyword, require_read_only, sql_push_statements

DEFAULT_MAXIMUM_BYTES_BILLED = 10 * 1024**3


class BigQueryDriver(Driver):
    platform = "bigquery"

    def __init__(self, config: Dict[str, Any], connection: str, cwd: str) -> None:
        super().__init__(config, connection, cwd)
        self._client: Any = None

    @property
    def client(self) -> Any:
        if self._client is None:
            from google.auth.exceptions import DefaultCredentialsError
            from google.cloud import bigquery

            try:
                self._client = bigquery.Client(project=self.config.get("project_id") or None, location=self.config.get("location") or None)
            except DefaultCredentialsError:
                raise DriverError("No Google credentials: run `gcloud auth application-default login` (or set GOOGLE_APPLICATION_CREDENTIALS).") from None
            except OSError as error:  # No project in the config or the credentials.
                raise DriverError(f"{error} Set config.project_id.") from None
        return self._client

    def close(self) -> None:
        if self._client is not None:
            self._client.close()

    def job_config(self, dry_run: bool = False) -> Any:
        from google.cloud import bigquery

        # A cached result would estimate 0 bytes.
        config = bigquery.QueryJobConfig(dry_run=dry_run, use_query_cache=not dry_run)
        config.maximum_bytes_billed = int(self.config.get("maximum_bytes_billed") or DEFAULT_MAXIMUM_BYTES_BILLED)
        return config

    def dry_run(self, sql: str) -> Dict[str, Any]:
        job = self.client.query(sql, job_config=self.job_config(dry_run=True))
        return {"statement_type": job.statement_type, "estimated_bytes_processed": job.total_bytes_processed}

    def test(self, args: Dict[str, Any]) -> Any:
        job = self.client.query("SELECT 1")
        job.result()
        return {"connected": True, "project": self.client.project, "location": job.location}

    def inspect(self, args: Dict[str, Any]) -> Any:
        limit = int_arg(args, "limit", DEFAULT_LIST_LIMIT)
        target = str(args.get("target") or "")
        parts = target.split(".") if target else []
        if not parts:
            datasets = [dataset.dataset_id for dataset in self.client.list_datasets(max_results=limit)]
            return {"project": self.client.project, "datasets": datasets}
        if len(parts) == 1:
            tables = [{"name": table.table_id, "type": table.table_type} for table in self.client.list_tables(target, max_results=limit)]
            return {"dataset": target, "tables": tables}
        if len(parts) > 3:
            raise DriverError("target is a dataset, dataset.table or project.dataset.table")
        table = self.client.get_table(target if len(parts) == 3 else f"{self.client.project}.{target}")
        return {
            "table": f"{table.project}.{table.dataset_id}.{table.table_id}",
            "kind": table.table_type,
            "description": table.description,
            "columns": [field_spec(field) for field in table.schema],
            "num_rows": table.num_rows,
            "num_bytes": table.num_bytes,
            "partitioning": table.time_partitioning.to_api_repr() if table.time_partitioning else None,
            "clustering": table.clustering_fields,
            **({"definition": table.view_query} if table.view_query else {}),
        }

    def pull(self, args: Dict[str, Any]) -> Any:
        limit = int_arg(args, "limit", DEFAULT_PULL_LIMIT)
        query, resource = args.get("query"), args.get("resource")
        estimate: Optional[Dict[str, Any]] = None
        if query:
            require_read_only(str(query))
            estimate = self.dry_run(str(query))
            if estimate["statement_type"] != "SELECT":
                raise DriverError(f"pull runs read-only SQL; {estimate['statement_type']} goes through push.")
            rows_iterator = self.client.query(str(query), job_config=self.job_config()).result(max_results=limit + 1)
        elif resource:
            table = str(resource) if str(resource).count(".") == 2 else f"{self.client.project}.{resource}"
            rows_iterator = self.client.list_rows(self.client.get_table(table), max_results=limit + 1)
        else:
            raise DriverError("pull needs a query or a resource (a dataset.table)")
        rows = [tuple(row.values()) for row in rows_iterator]
        columns = [field.name for field in rows_iterator.schema]
        result = table_result(self.connection, self.cwd, columns, rows[:limit], len(rows) > limit, args.get("output_file"))
        return {**result, "estimated_bytes_processed": estimate["estimated_bytes_processed"]} if estimate else result

    def push(self, args: Dict[str, Any]) -> Any:
        from google.api_core.exceptions import GoogleAPICallError

        statements = sql_push_statements(self.platform, args)
        if args.get("dry_run"):
            return {"dry_run": True, "statements": self.dry_run_statements(statements)}
        done: List[Dict[str, Any]] = []
        for statement in statements:
            try:
                job = self.client.query(statement, job_config=self.job_config())
                job.result()
            except GoogleAPICallError as error:
                ran = f"; these ran: {[entry['statement'] for entry in done]}" if done else "; nothing ran before it"
                raise DriverError(f"Failed: {statement}\n{error.message}{ran}") from None
            done.append({"statement": statement, "statement_type": job.statement_type, "rowcount": job.num_dml_affected_rows, "job_id": job.job_id})
        return {"statements": done}

    def dry_run_statements(self, statements: List[str]) -> List[Dict[str, Any]]:
        """Each statement's dry run. An error fails the dry run unless an earlier statement changes
        schemas: the error may then be that statement's missing effect (a table it creates)."""
        from google.api_core.exceptions import GoogleAPICallError

        plans: List[Dict[str, Any]] = []
        for statement in statements:
            try:
                plans.append({"statement": statement, **self.dry_run(statement)})
            except GoogleAPICallError as error:
                if all(first_keyword(entry["statement"]) in SqlDriver.explainable for entry in plans):
                    raise DriverError(f"Dry run failed for: {statement}\n{error.message}") from None
                plans.append({"statement": statement, "error": error.message})
        return plans


def field_spec(field: Any) -> Dict[str, Any]:
    spec: Dict[str, Any] = {"name": field.name, "type": field.field_type, "mode": field.mode}
    if field.description:
        spec["description"] = field.description
    if field.fields:
        spec["fields"] = [field_spec(inner) for inner in field.fields]
    return spec


if __name__ == "__main__":
    serve(BigQueryDriver)

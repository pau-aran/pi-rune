# Adapted from DataHub (https://github.com/datahub-project/datahub), Apache License 2.0,
# (c) 2015 LinkedIn Corp.:
#   metadata-ingestion/src/datahub/ingestion/source/sql/postgres/source.py (BasePostgresConfig)
#   metadata-ingestion/src/datahub/ingestion/source/sql/postgres/query.py (list_databases)
#   datahub-web-react/src/app/ingestV2/source/builder/RecipeForm/postgres.ts (fields)
# Modified for Daisy Bloom: a connection registry driver on psycopg 3, without DataHub's ingestion,
# lineage, RDS IAM auth or emitters.
"""Postgres: `SqlDriver` with read-only pull transactions and the server's databases in `inspect`.

Pulls and dry runs run in a `READ ONLY` transaction and through the extended query protocol, so
the server itself refuses writes and more than one statement. SELECT, WITH, VALUES and TABLE
stream through a server-side cursor; SHOW and EXPLAIN run as a prepared statement.

Config: `host_port`, `database`, `username`, `password` (or libpq's own `PGPASSWORD` / `~/.pgpass`),
or a whole `sqlalchemy_uri`; `options` go to SQLAlchemy's `create_engine`.
"""

from typing import Any, Dict, List, Tuple

import psycopg
import sqlalchemy as sa

from base import DriverError
from protocol import serve
from sql_base import SqlDriver, first_keyword

# The statements `DECLARE ... CURSOR FOR` takes, which `stream_results` sends.
CURSOR_KEYWORDS = ("select", "with", "values", "table")

# Template databases cannot be connected to; rdsadmin is AWS RDS's own.
POSTGRES_SYSTEM_DATABASES = ("template0", "template1", "rdsadmin")


class PostgresDriver(SqlDriver):
    platform = "postgres"
    scheme = "postgresql+psycopg"

    def read_connection(self) -> sa.engine.Connection:
        # Override configured autocommit for reads and previews so the dialect starts a read-only transaction.
        return self.engine.execution_options(isolation_level="READ COMMITTED", postgresql_readonly=True).connect()

    def read_rows(self, conn: sa.engine.Connection, sql: str, count: int) -> Tuple[List[str], List[Tuple[Any, ...]]]:
        # psycopg sends both the server-side cursor's DECLARE and a prepared statement with the
        # extended query protocol, which refuses more than one statement. A prepared statement
        # without parameters leaves `%` as written.
        if first_keyword(sql) in CURSOR_KEYWORDS:
            return super().read_rows(conn, sql, count)
        with conn.connection.driver_connection.cursor() as cursor:
            try:
                cursor.execute(sql, prepare=True)
                rows = cursor.fetchmany(count) if cursor.description is not None else None
            except psycopg.Error as error:
                # SQLAlchemy's own error, as from `exec_driver_sql`, so a dry run reports it per statement.
                raise sa.exc.DBAPIError.instance(sql, None, error, psycopg.Error) from None
            if rows is None:
                raise DriverError("The statement returned no rows; changes go through push.")
            return [column.name for column in cursor.description], rows

    def test(self, args: Dict[str, Any]) -> Any:
        result = super().test(args)
        with self.engine.connect() as conn:
            row = conn.exec_driver_sql("SELECT current_database(), current_user").one()
        return {**result, "database": row[0], "user": row[1]}

    def inspect(self, args: Dict[str, Any]) -> Any:
        result = super().inspect(args)
        if args.get("target"):
            return result
        with self.engine.connect() as conn:
            rows = conn.execute(
                sa.text("SELECT datname FROM pg_database WHERE NOT (datname = ANY(:system)) ORDER BY datname"),
                {"system": list(POSTGRES_SYSTEM_DATABASES)},
            )
            return {"databases": [row[0] for row in rows], **result}


if __name__ == "__main__":
    serve(PostgresDriver)

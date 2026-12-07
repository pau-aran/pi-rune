# Adapted from DataHub (https://github.com/datahub-project/datahub), Apache License 2.0,
# (c) 2015 LinkedIn Corp.:
#   metadata-ingestion/src/datahub/ingestion/source/sql/sqlalchemy_uri.py (parse_host_port, make_sqlalchemy_uri)
#   metadata-ingestion/src/datahub/ingestion/source/sql/sql_config.py (host_port / sqlalchemy_uri / options)
#   metadata-ingestion/src/datahub/ingestion/source/sql/sqlalchemy_probe.py (schema introspection)
#   metadata-ingestion/src/datahub/ingestion/source/sql/sqlalchemy_data_reader.py (table sample)
# Modified for Daisy Bloom: one SQLAlchemy driver for the connection registry's test/inspect/pull/push,
# without DataHub's config models, probe framework, emitters or telemetry.
"""The shared SQLAlchemy driver. A SQL platform's driver subclasses `SqlDriver` and sets `scheme`;
it overrides `url()` for its own config, `read_connection()` when the database can enforce
read-only transactions, `read_rows()` when its DBAPI needs another way to run one statement, and
`explain()` when its dry run is not `EXPLAIN <statement>`.

- `test`: connects and runs `SELECT 1`.
- `inspect`: no target lists schemas; a schema lists its tables and views; `schema.table` (or a
  table of the default schema) describes columns, keys, indexes, comment and view definition.
- `pull`: one read-only statement (`query`) or a table sample (`resource`), in a transaction that
  is always rolled back, its rows streamed up to `limit`. The keyword check (`require_read_only`)
  is only an early, friendly error: the boundary is the database's own (a read-only transaction,
  one statement per call) and, where it has none, read-scoped credentials.
- `push`: action `sql`, payload the SQL text (one or more statements), run in one transaction.
  With `dry_run`, each statement is `EXPLAIN`ed instead; nothing is written.
"""

from typing import Any, Dict, List, Optional, Tuple

import sqlalchemy as sa
import sqlparse
from sqlalchemy.engine import URL

from base import DEFAULT_LIST_LIMIT, DEFAULT_PULL_LIMIT, Driver, DriverError, int_arg, json_value, table_result

# SQL as written: a DBAPI with `%s` placeholders must not read the `%` of `LIKE 'a%'` as one.
AS_WRITTEN = {"no_parameters": True}

# The rows an `EXPLAIN` may answer.
EXPLAIN_ROWS = 10_000

# Statements a pull may run: an early error only. The database enforces read-only in
# `read_connection` and `read_rows` where it can.
READ_KEYWORDS = ("select", "with", "show", "describe", "desc", "values", "table")


def parse_host_port(host_port: str, default_port: Optional[int] = None) -> Tuple[str, Optional[int]]:
    """`host:port` (or just `host`) as its parts."""
    host, separator, port = host_port.rpartition(":")
    if not separator:
        return host_port, default_port
    try:
        return host, int(port)
    except ValueError:
        return host, default_port


def make_sqlalchemy_uri(
    scheme: str, username: Optional[str], password: Optional[str], at: Optional[str], db: Optional[str], uri_opts: Optional[Dict[str, Any]] = None
) -> URL:
    host, port = parse_host_port(at) if at else (None, None)
    query = {key: value for key, value in (uri_opts or {}).items() if value is not None}
    return URL.create(drivername=scheme, username=username, password=password, host=host, port=port, database=db, query=query)


def split_statements(sql: str) -> List[str]:
    """`sql`'s statements, without their trailing `;`."""
    statements = (statement.strip().rstrip(";").strip() for statement in sqlparse.split(sql))
    return [statement for statement in statements if statement]


def first_keyword(statement: str) -> str:
    token = sqlparse.parse(statement)[0].token_first(skip_cm=True, skip_ws=True)
    return token.normalized.lower() if token is not None else ""


def require_read_only(query: str) -> None:
    """Refuse a pull that is not one read-only statement."""
    statements = split_statements(query)
    if len(statements) != 1:
        raise DriverError(f"pull runs exactly one statement (got {len(statements)}); changes go through push.")
    parsed = sqlparse.parse(statements[0])
    keyword = first_keyword(statements[0])
    if keyword not in READ_KEYWORDS or (keyword in ("select", "with") and parsed[0].get_type() != "SELECT"):
        raise DriverError(f"pull runs read-only SQL ({', '.join(READ_KEYWORDS)}); {keyword.upper() or 'this'} goes through push.")
    if any(token.ttype in sqlparse.tokens.Keyword and token.normalized == "INTO" for token in parsed[0].flatten()):
        raise DriverError("SELECT INTO goes through push.")


def sql_push_statements(platform: str, args: Dict[str, Any]) -> List[str]:
    """The statements of a push with action `sql` and the SQL text (or `{ "sql": ... }`) as payload."""
    if args.get("action") != "sql":
        raise DriverError(f'{platform} push supports the action "sql" (got {args.get("action")!r})')
    payload = args.get("payload")
    sql = payload.get("sql") if isinstance(payload, dict) else payload
    statements = split_statements(sql) if isinstance(sql, str) else []
    if not statements:
        raise DriverError('push "sql" needs the SQL text as payload (or { "sql": "..." })')
    return statements


class SqlDriver(Driver):
    scheme = ""
    # The statements `EXPLAIN` covers; a dry run shows the others unchecked.
    explainable = ("select", "insert", "update", "delete", "merge", "with", "values")

    def __init__(self, config: Dict[str, Any], connection: str, cwd: str) -> None:
        super().__init__(config, connection, cwd)
        self._engine: Optional[sa.engine.Engine] = None

    def url(self) -> Any:
        """The SQLAlchemy URL: `sqlalchemy_uri` when given, else built from `host_port`, `database`, `username`, `password`."""
        uri = self.config.get("sqlalchemy_uri")
        if uri:
            return uri
        host_port = self.config.get("host_port")
        if not host_port:
            raise DriverError("config needs host_port or sqlalchemy_uri")
        get = self.config.get
        return make_sqlalchemy_uri(self.scheme, get("username"), get("password"), host_port, get("database"))

    def engine_options(self) -> Dict[str, Any]:
        """`config.options`, passed to `create_engine` (e.g. `{ "connect_args": { "sslmode": "require" } }`)."""
        options = self.config.get("options") or {}
        if not isinstance(options, dict):
            raise DriverError("config.options must be an object")
        return dict(options)

    @property
    def engine(self) -> sa.engine.Engine:
        if self._engine is None:
            self._engine = sa.create_engine(self.url(), **self.engine_options())
        return self._engine

    def close(self) -> None:
        if self._engine is not None:
            self._engine.dispose()

    def read_connection(self) -> sa.engine.Connection:
        """Open a connection for pulls and dry runs; use native read-only transactions when available."""
        return self.engine.connect()

    def read_rows(self, conn: sa.engine.Connection, sql: str, count: int) -> Tuple[List[str], List[Tuple[Any, ...]]]:
        """Run one read statement and fetch at most `count` rows, streamed where the DBAPI can."""
        result = conn.exec_driver_sql(sql, execution_options={**AS_WRITTEN, "stream_results": True})
        if not result.returns_rows:
            raise DriverError("The statement returned no rows; changes go through push.")
        return list(result.keys()), [tuple(row) for row in result.fetchmany(count)]

    def explain(self, conn: sa.engine.Connection, statement: str) -> Any:
        _, rows = self.read_rows(conn, f"EXPLAIN {statement}", EXPLAIN_ROWS)
        if rows and len(rows[0]) == 1:
            return "\n".join(str(row[0]) for row in rows)
        return [json_value(list(row)) for row in rows]

    def test(self, args: Dict[str, Any]) -> Any:
        with self.engine.connect() as conn:
            conn.exec_driver_sql("SELECT 1").fetchall()
            version = conn.dialect.server_version_info
        return {"connected": True, "dialect": self.engine.dialect.name, "server_version": ".".join(map(str, version or ())) or None}

    def inspect(self, args: Dict[str, Any]) -> Any:
        limit = int_arg(args, "limit", DEFAULT_LIST_LIMIT)
        target = args.get("target")
        inspector = sa.inspect(self.engine)
        schemas = inspector.get_schema_names()
        if not target:
            return {"default_schema": inspector.default_schema_name, "schemas": schemas[:limit]}
        if target in schemas:
            return {
                "schema": target,
                "tables": inspector.get_table_names(schema=target)[:limit],
                "views": inspector.get_view_names(schema=target)[:limit],
            }
        schema, _, name = str(target).rpartition(".")
        return self.describe(inspector, schema or inspector.default_schema_name, name)

    def describe(self, inspector: Any, schema: Optional[str], name: str) -> Dict[str, Any]:
        is_view = name in inspector.get_view_names(schema=schema)
        if not is_view and not inspector.has_table(name, schema=schema):
            raise DriverError(f"No schema, table or view named {schema}.{name}" if schema else f"No table or view named {name}")
        columns = [
            {
                "name": column["name"],
                "type": str(column["type"]),
                "nullable": column.get("nullable"),
                "default": str(column["default"]) if column.get("default") is not None else None,
                **({"comment": column["comment"]} if column.get("comment") else {}),
            }
            for column in inspector.get_columns(name, schema=schema)
        ]
        result: Dict[str, Any] = {"schema": schema, "name": name, "kind": "view" if is_view else "table", "columns": columns}
        details = {
            "primary_key": lambda: inspector.get_pk_constraint(name, schema=schema),
            "foreign_keys": lambda: inspector.get_foreign_keys(name, schema=schema),
            "indexes": lambda: inspector.get_indexes(name, schema=schema),
            "comment": lambda: inspector.get_table_comment(name, schema=schema).get("text"),
            **({"definition": lambda: inspector.get_view_definition(name, schema=schema)} if is_view else {}),
        }
        for key, read in details.items():
            try:
                result[key] = json_value(read())
            except NotImplementedError:
                pass
        return result

    def pull(self, args: Dict[str, Any]) -> Any:
        limit = int_arg(args, "limit", DEFAULT_PULL_LIMIT)
        query, resource = args.get("query"), args.get("resource")
        if query:
            require_read_only(str(query))
        elif not resource:
            raise DriverError("pull needs a query or a resource (a table name)")
        # Never committed: closing the connection rolls the transaction back.
        with self.read_connection() as conn:
            if query:
                columns, rows = self.read_rows(conn, str(query), limit + 1)
            else:
                schema, _, name = str(resource).rpartition(".")
                table = sa.Table(name, sa.MetaData(), schema=schema or None)
                result = conn.execute(sa.select(sa.text("*")).select_from(table).limit(limit + 1))
                columns = list(result.keys())
                rows = [tuple(row) for row in result.fetchmany(limit + 1)]
        return table_result(self.connection, self.cwd, columns, rows[:limit], len(rows) > limit, args.get("output_file"))

    def push(self, args: Dict[str, Any]) -> Any:
        statements = sql_push_statements(self.platform, args)
        if args.get("dry_run"):
            return {"dry_run": True, "statements": self.dry_run(statements)}
        done = []
        with self.engine.begin() as conn:
            for statement in statements:
                rowcount = conn.exec_driver_sql(statement, execution_options=AS_WRITTEN).rowcount
                done.append({"statement": statement, "rowcount": rowcount if rowcount >= 0 else None})
        return {"statements": done}

    def dry_run(self, statements: List[str]) -> List[Dict[str, Any]]:
        """Each statement's `EXPLAIN`. An `EXPLAIN` error fails the dry run unless an earlier statement
        went unchecked: the error may then be that statement's missing effect (a table it creates)."""
        plans: List[Dict[str, Any]] = []
        for statement in statements:
            entry: Dict[str, Any] = {"statement": statement}
            plans.append(entry)
            if first_keyword(statement) not in self.explainable:
                entry["note"] = "EXPLAIN does not cover this statement; it was not checked."
                continue
            try:
                # A connection of its own, rolled back, so one failure does not abort the next.
                with self.read_connection() as conn:
                    entry["plan"] = self.explain(conn, statement)
            except sa.exc.DBAPIError as error:
                message = str(error.orig).strip()
                if all("note" not in earlier for earlier in plans):
                    raise DriverError(f"EXPLAIN failed for: {statement}\n{message}") from None
                entry["error"] = message
        return plans

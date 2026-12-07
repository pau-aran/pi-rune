# Adapted from DataHub (https://github.com/datahub-project/datahub), Apache License 2.0,
# (c) 2015 LinkedIn Corp.:
#   metadata-ingestion/src/datahub/ingestion/source/snowflake/snowflake_connection.py (auth types, account_id, connect args)
#   metadata-ingestion/src/datahub/ingestion/source/snowflake/snowflake_config.py
#   datahub-web-react/src/app/ingestV2/source/builder/RecipeForm/snowflake.ts (fields)
# Modified for Daisy Bloom: a connection registry driver on snowflake-sqlalchemy, signing in with the
# person's own SSO by default, without DataHub's OAuth token generator, ingestion or emitters.
"""Snowflake: `SqlDriver` on snowflake-sqlalchemy.

Config: `account_id`, `username`, `authentication_type` (default `EXTERNAL_BROWSER_AUTHENTICATOR`:
the person's SSO in their browser, cached by the connector between runs), `warehouse`, `role`,
`database`, `schema`; `password` for `DEFAULT_AUTHENTICATOR`; `private_key_path` (or
`private_key`) and `private_key_password` for `KEY_PAIR_AUTHENTICATOR`; `token` for
`OAUTH_AUTHENTICATOR_TOKEN`; `options` go to SQLAlchemy's `create_engine`.

Every session sets `MULTI_STATEMENT_COUNT=1`, so Snowflake itself runs one statement per call
whatever the account default. Snowflake has no read-only transactions: the pull's keyword check is
only an early error, and a read-only connection needs a role granted only reads. DDL in a push
commits as it runs.

Not `snowflake.py`: run as a script, that name would shadow the `snowflake` package.
"""

import re
from typing import Any, Dict

from protocol import serve
from base import DriverError
from sql_base import SqlDriver

# DataHub's `authentication_type` names, as the connector's `authenticator` values.
AUTHENTICATORS: Dict[str, str] = {
    "DEFAULT_AUTHENTICATOR": "snowflake",
    "EXTERNAL_BROWSER_AUTHENTICATOR": "externalbrowser",
    "KEY_PAIR_AUTHENTICATOR": "SNOWFLAKE_JWT",
    "OAUTH_AUTHENTICATOR_TOKEN": "oauth",
    "WORKLOAD_IDENTITY_AUTHENTICATOR": "WORKLOAD_IDENTITY",
}


def clean_account_id(account_id: str) -> str:
    """`https://xy12345.eu-west-1.snowflakecomputing.com/` as `xy12345.eu-west-1`."""
    account_id = re.sub(r"^https?://", "", account_id.strip()).rstrip("/")
    return re.sub(r"\.snowflakecomputing\.com$", "", account_id)


class SnowflakeDriver(SqlDriver):
    platform = "snowflake"
    scheme = "snowflake"

    def authentication_type(self) -> str:
        auth = str(self.config.get("authentication_type") or "EXTERNAL_BROWSER_AUTHENTICATOR")
        if auth not in AUTHENTICATORS:
            raise DriverError(f"config.authentication_type must be one of {', '.join(AUTHENTICATORS)} (got {auth})")
        return auth

    def url(self) -> Any:
        from snowflake.sqlalchemy import URL

        get = self.config.get
        auth = self.authentication_type()
        if not get("account_id"):
            raise DriverError("config needs account_id")
        if auth == "DEFAULT_AUTHENTICATOR" and not get("password"):
            raise DriverError("DEFAULT_AUTHENTICATOR needs config.password")
        parts = {
            "account": clean_account_id(str(get("account_id"))),
            "user": get("username"),
            "password": get("password") if auth == "DEFAULT_AUTHENTICATOR" else None,
            "database": get("database"),
            "schema": get("schema") if get("database") else None,
            "warehouse": get("warehouse"),
            "role": get("role"),
            "authenticator": AUTHENTICATORS[auth],
        }
        return URL(**{key: value for key, value in parts.items() if value})

    def engine_options(self) -> Dict[str, Any]:
        options = super().engine_options()
        connect_args = dict(options.get("connect_args") or {})
        auth, get = self.authentication_type(), self.config.get
        if auth == "KEY_PAIR_AUTHENTICATOR":
            if get("private_key"):
                connect_args.setdefault("private_key", self.private_key_der())
            elif get("private_key_path"):
                connect_args.setdefault("private_key_file", get("private_key_path"))
                if get("private_key_password"):
                    connect_args.setdefault("private_key_file_pwd", get("private_key_password"))
            else:
                raise DriverError("KEY_PAIR_AUTHENTICATOR needs config.private_key_path or config.private_key")
        if auth == "OAUTH_AUTHENTICATOR_TOKEN":
            if not get("token"):
                raise DriverError("OAUTH_AUTHENTICATOR_TOKEN needs config.token")
            connect_args.setdefault("token", get("token"))
        # Snowflake refuses a call with more than one statement, whatever the account or user default.
        connect_args["session_parameters"] = {**(connect_args.get("session_parameters") or {}), "MULTI_STATEMENT_COUNT": 1}
        return {**options, "connect_args": connect_args}

    def private_key_der(self) -> bytes:
        from cryptography.hazmat.primitives import serialization

        password = self.config.get("private_key_password")
        key = serialization.load_pem_private_key(
            str(self.config["private_key"]).replace("\\n", "\n").encode(), password=password.encode() if password else None
        )
        return key.private_bytes(serialization.Encoding.DER, serialization.PrivateFormat.PKCS8, serialization.NoEncryption())

    def explain(self, conn: Any, statement: str) -> Any:
        return super().explain(conn, f"USING TEXT {statement}")

    def test(self, args: Dict[str, Any]) -> Any:
        result = super().test(args)
        with self.engine.connect() as conn:
            row = conn.exec_driver_sql("SELECT CURRENT_USER(), CURRENT_ROLE(), CURRENT_WAREHOUSE(), CURRENT_DATABASE()").one()
        return {**result, "user": row[0], "role": row[1], "warehouse": row[2], "database": row[3]}

    def inspect(self, args: Dict[str, Any]) -> Any:
        """Without a target, also the databases; schemas and tables come from `config.database`."""
        if args.get("target"):
            return super().inspect(args)
        result = super().inspect(args) if self.config.get("database") else {}
        with self.engine.connect() as conn:
            databases = [row["name"] for row in conn.exec_driver_sql("SHOW TERSE DATABASES").mappings()]
        return {"databases": databases, **result}


if __name__ == "__main__":
    serve(SnowflakeDriver)

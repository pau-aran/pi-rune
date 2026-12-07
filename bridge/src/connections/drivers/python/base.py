"""What every Python driver shares: the driver base class, JSON-safe values, and the pull result
that keeps chat context small (`docs/connections-plan.md` §4).

A pull's rows come back inline while they are few; past `INLINE_ROWS` rows or `INLINE_BYTES` of
JSON, or when the caller names `output_file`, they spill to a Parquet (`pyarrow`) or CSV file in
`<workspace>/.daisy-bloom/data/` and the answer carries `{ file, row_count, columns, preview_rows }`.
"""

import base64
import csv
import datetime
import decimal
import json
import math
import os
import re
import uuid
from typing import Any, Dict, List, Optional, Sequence

INLINE_ROWS = 100
INLINE_BYTES = 64_000
PREVIEW_ROWS = 10
DEFAULT_PULL_LIMIT = 100_000
DEFAULT_LIST_LIMIT = 500


class DriverError(Exception):
    """A failure the person can act on; its message is the whole answer."""


class Driver:
    """One connection's driver for one request. Subclasses implement the operations they support."""

    platform = "driver"

    def __init__(self, config: Dict[str, Any], connection: str, cwd: str) -> None:
        self.config = config
        self.connection = connection
        self.cwd = cwd

    def test(self, args: Dict[str, Any]) -> Any:
        raise DriverError(f"{self.platform} does not support test")

    def inspect(self, args: Dict[str, Any]) -> Any:
        raise DriverError(f"{self.platform} does not support inspect")

    def pull(self, args: Dict[str, Any]) -> Any:
        raise DriverError(f"{self.platform} does not support pull")

    def push(self, args: Dict[str, Any]) -> Any:
        raise DriverError(f"{self.platform} does not support push")

    def close(self) -> None:
        pass


def int_arg(args: Dict[str, Any], name: str, default: int) -> int:
    value = args.get(name)
    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        raise DriverError(f"{name} must be a positive integer")
    return value


def json_default(value: Any) -> Any:
    """`json.dumps`'s fallback for the values database libraries return."""
    if isinstance(value, decimal.Decimal):
        return str(value)
    if isinstance(value, (datetime.datetime, datetime.date, datetime.time)):
        return value.isoformat()
    if isinstance(value, datetime.timedelta):
        return value.total_seconds()
    if isinstance(value, (bytes, bytearray, memoryview)):
        return base64.b64encode(bytes(value)).decode("ascii")
    if isinstance(value, (set, frozenset, tuple)):
        return list(value)
    if isinstance(value, uuid.UUID):
        return str(value)
    return str(value)


def json_value(value: Any) -> Any:
    """`value` as plain JSON (strict: no NaN or Infinity, which JavaScript cannot parse)."""
    if value is None or isinstance(value, (bool, int, str)):
        return value
    if isinstance(value, float):
        return value if math.isfinite(value) else str(value)
    if isinstance(value, dict):
        return {str(key): json_value(inner) for key, inner in value.items()}
    if isinstance(value, (list, tuple, set, frozenset)):
        return [json_value(inner) for inner in value]
    return json_value(json_default(value))


def table_result(
    connection: str,
    cwd: str,
    columns: Sequence[str],
    rows: Sequence[Sequence[Any]],
    truncated: bool,
    output_file: Optional[str] = None,
) -> Dict[str, Any]:
    """A pull's answer: the rows inline, or spilled to a file with a preview."""
    columns = [str(name) for name in columns]
    clean = []
    remaining = INLINE_BYTES - 2  # Array brackets; charge each row for its separator too.
    for row in rows[: INLINE_ROWS if len(rows) <= INLINE_ROWS and not output_file else PREVIEW_ROWS]:
        converted = [json_value(cell) for cell in row]
        remaining -= len(json.dumps(converted)) + 2
        if remaining < 0:
            break
        clean.append(converted)
    small = len(clean) == len(rows)
    result: Dict[str, Any] = {"columns": columns, "row_count": len(rows)}
    if truncated:
        result["truncated"] = True
    if small and not output_file:
        return {**result, "rows": clean}
    path = data_file(connection, cwd, output_file)
    if path.endswith(".csv"):
        write_csv(path, columns, rows)
    else:
        write_parquet(path, columns, rows)
    return {"file": os.path.relpath(path, cwd), **result, "preview_rows": clean[:PREVIEW_ROWS]}


def data_file(connection: str, cwd: str, output_file: Optional[str]) -> str:
    """The workspace file a pull spills to: `output_file`, or `.daisy-bloom/data/<connection>-<time>.parquet`."""
    if not output_file:
        stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S-%f")
        name = re.sub(r"[^A-Za-z0-9_.-]", "_", connection)
        output_file = os.path.join(".daisy-bloom", "data", f"{name}-{stamp}.parquet")
    if not output_file.endswith((".parquet", ".csv")):
        raise DriverError("output_file must end in .parquet or .csv")
    path = workspace_data_path(cwd, output_file)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    return path


def workspace_data_path(cwd: str, name: str) -> str:
    """Resolve a data path, rejecting symlinks out of the workspace and other Windows drives."""
    root = os.path.realpath(cwd)
    path = os.path.realpath(os.path.join(root, name))
    try:
        if os.path.commonpath([path, root]) == root:
            return path
    except ValueError:  # Paths on different Windows drives.
        pass
    raise DriverError("Data file must be inside the workspace")


def private_data_file(path: str, flags: int) -> int:
    """Open a new spill or download without overwriting existing files."""
    return os.open(path, flags, 0o600)


def cell_text(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    if isinstance(value, (dict, list)):
        return json.dumps(json_value(value))
    return str(json_value(value))


def write_csv(path: str, columns: List[str], rows: Sequence[Sequence[Any]]) -> None:
    with open(path, "x", newline="", encoding="utf-8", opener=private_data_file) as handle:
        writer = csv.writer(handle)
        writer.writerow(columns)
        for row in rows:
            writer.writerow([cell_text(cell) for cell in row])


def write_parquet(path: str, columns: List[str], rows: Sequence[Sequence[Any]]) -> None:
    import pyarrow as pa
    import pyarrow.parquet as pq

    arrays = []
    for index in range(len(columns)):
        values = [row[index] for row in rows]
        try:
            arrays.append(pa.array(values))
        except (pa.ArrowException, TypeError, ValueError, OverflowError):
            # Mixed or library-specific values: keep them as text rather than fail the pull.
            arrays.append(pa.array([None if value is None else cell_text(value) for value in values], pa.string()))
    with open(path, "xb", opener=private_data_file) as handle:
        pq.write_table(pa.Table.from_arrays(arrays, names=columns), handle)

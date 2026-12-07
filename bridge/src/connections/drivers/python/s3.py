# Adapted from DataHub (https://github.com/datahub-project/datahub), Apache License 2.0,
# (c) 2015 LinkedIn Corp.:
#   metadata-ingestion/src/datahub/ingestion/source/aws/aws_common.py (AwsConnectionConfig.get_session, assume_role)
#   metadata-ingestion/src/datahub/ingestion/source/s3/s3_probe.py (bucket listing)
#   metadata-ingestion/src/datahub/ingestion/source/s3/config.py (aws_config fields)
# Modified for Daisy Bloom: a connection registry driver on boto3, without DataHub's path specs,
# probe framework, profiling, environment detection, emitters or telemetry.
"""S3: buckets, prefixes and objects with the engineer's own AWS credentials.

Config (DataHub's `aws_config`): `aws_profile` (a named or SSO profile: run `aws sso login` first),
or `aws_access_key_id` / `aws_secret_access_key` / `aws_session_token`, else boto3's default chain;
`aws_role` (an ARN, or a list of ARNs / `{ RoleArn, ExternalId, ... }` assumed in turn);
`aws_region`; `aws_endpoint_url` (an S3-compatible server); `bucket` (the default bucket);
`max_download_bytes` (the most bytes one pull or inspect reads; default 1 GiB).

An object is `s3://bucket/key`; without the scheme it is a key of `bucket`, or `bucket/key` when no
`bucket` is configured.

- `test`: the caller's identity (STS), or the bucket count on a custom endpoint.
- `inspect`: no target lists buckets (or the default bucket's top level); a bucket or prefix lists
  its prefixes and objects; an object describes it, with the schema of a Parquet object.
- `pull`: `resource` an object. Parquet and CSV objects answer `limit` rows like a SQL pull; any
  other object up to `max_download_bytes` downloads to `output_file` or `.daisy-bloom/data/`, with a
  text preview. Every read is a ranged GET pinned to the version (or ETag) `head_object` saw and
  counted against `max_download_bytes`; a failed download leaves no file.
- `push`: `put_object` `{ key, file | content, content_type? }` (`file` a workspace path),
  `copy_object` `{ source, destination }`, `delete_object` `{ key }`. `dry_run` checks the objects
  and says what would change.
"""

import csv
import io
import os
import re
import shutil
from typing import Any, Dict, List, Optional, Tuple

import boto3
from botocore.exceptions import ClientError, NoCredentialsError, SSOError, TokenRetrievalError

from base import DEFAULT_LIST_LIMIT, DEFAULT_PULL_LIMIT, Driver, DriverError, data_file, int_arg, json_value, private_data_file, table_result, workspace_data_path
from protocol import serve

PREVIEW_BYTES = 4_000
DEFAULT_MAX_DOWNLOAD_BYTES = 1024**3
DOWNLOAD_CHUNK_BYTES = 8 << 20
TABLE_SUFFIXES = (".parquet", ".csv")


def parse_uri(value: Any, default_bucket: Optional[str]) -> Tuple[str, str]:
    """`(bucket, key)` of `s3://bucket/key`, of a key of `default_bucket`, or of `bucket/key`."""
    text = str(value or "").strip()
    if text.startswith("s3://"):
        bucket, _, key = text[5:].partition("/")
    elif default_bucket:
        bucket, key = default_bucket, text.lstrip("/")
    else:
        bucket, _, key = text.lstrip("/").partition("/")
    if not bucket:
        raise DriverError(f"Expected s3://bucket/key or bucket/key (got {value!r})")
    return bucket, key


def assume_roles(session: boto3.Session, roles: Any, region: Optional[str]) -> boto3.Session:
    """`session` after assuming each role of `aws_role` in turn (DataHub's role chaining)."""
    for role in roles if isinstance(roles, list) else [roles]:
        role_args = {"RoleArn": role} if isinstance(role, str) else dict(role)
        if not role_args.get("RoleArn"):
            raise DriverError("config.aws_role needs a role ARN or { RoleArn, ... }")
        role_args.setdefault("RoleSessionName", "daisy-bloom")
        credentials = session.client("sts", region_name=region).assume_role(**role_args)["Credentials"]
        session = boto3.Session(
            aws_access_key_id=credentials["AccessKeyId"],
            aws_secret_access_key=credentials["SecretAccessKey"],
            aws_session_token=credentials["SessionToken"],
            region_name=region,
        )
    return session


class RangeReader(io.RawIOBase):
    """An object read with ranged GETs, so Parquet's footer is read without the whole object. Each GET
    is pinned to the version `head` describes (its VersionId, else its ETag), so an overwrite fails
    the read instead of changing its size, and all GETs together read at most `budget` bytes."""

    def __init__(self, call: Any, bucket: str, key: str, head: Dict[str, Any], budget: int) -> None:
        self.call, self.bucket, self.key, self.size, self.position = call, bucket, key, head["ContentLength"], 0
        self.budget, self.remaining = budget, budget
        self.pin = {name: head[field] for name, field in (("VersionId", "VersionId"), ("IfMatch", "ETag")) if head.get(field)}

    def readable(self) -> bool:
        return True

    def seekable(self) -> bool:
        return True

    def tell(self) -> int:
        return self.position

    def seek(self, offset: int, whence: int = io.SEEK_SET) -> int:
        self.position = {io.SEEK_SET: 0, io.SEEK_CUR: self.position, io.SEEK_END: self.size}[whence] + offset
        return self.position

    def readinto(self, buffer: Any) -> int:
        end = min(self.position + len(buffer), self.size)
        if end <= self.position:
            return 0
        if self.remaining <= 0:
            raise DriverError(f"Reading s3://{self.bucket}/{self.key} passes the {self.budget:,}-byte download cap; raise config.max_download_bytes to pull it")
        end = min(end, self.position + self.remaining)
        wanted = end - self.position
        stream = self.call("get_object", Bucket=self.bucket, Key=self.key, Range=f"bytes={self.position}-{end - 1}", **self.pin)["Body"]
        body = stream.read(wanted + 1)
        stream.close()
        if len(body) > wanted:
            raise DriverError(f"s3://{self.bucket}/{self.key}: the server ignored the byte range of a read")
        self.remaining -= len(body)
        buffer[: len(body)] = body
        self.position += len(body)
        return len(body)


class S3Driver(Driver):
    platform = "s3"

    def __init__(self, config: Dict[str, Any], connection: str, cwd: str) -> None:
        super().__init__(config, connection, cwd)
        self._client: Any = None

    @property
    def client(self) -> Any:
        if self._client is None:
            self._client = self.session().client("s3", endpoint_url=self.config.get("aws_endpoint_url") or None)
        return self._client

    def session(self) -> boto3.Session:
        """DataHub's order: explicit keys, then a named profile, then boto3's default chain; then `aws_role`."""
        get = self.config.get
        region = get("aws_region") or None
        if get("aws_access_key_id") and get("aws_secret_access_key"):
            session = boto3.Session(
                aws_access_key_id=get("aws_access_key_id"),
                aws_secret_access_key=get("aws_secret_access_key"),
                aws_session_token=get("aws_session_token") or None,
                region_name=region,
            )
        else:
            session = boto3.Session(profile_name=get("aws_profile") or None, region_name=region)
        return assume_roles(session, get("aws_role"), region) if get("aws_role") else session

    def call(self, operation: str, missing_ok: bool = False, **params: Any) -> Any:
        """`client.<operation>(**params)`, with failures the person can act on; with `missing_ok`, None for a missing object."""
        try:
            return getattr(self.client, operation)(**params)
        except (SSOError, TokenRetrievalError) as error:
            profile = self.config.get("aws_profile")
            raise DriverError(f"AWS SSO session expired or missing: run `aws sso login{f' --profile {profile}' if profile else ''}` ({error})") from None
        except NoCredentialsError:
            raise DriverError("No AWS credentials: set config.aws_profile, run `aws sso login` or `aws configure`") from None
        except ClientError as error:
            info = error.response.get("Error", {})
            if missing_ok and info.get("Code") in ("404", "NoSuchKey", "NotFound"):
                return None
            raise DriverError(f"S3 {operation} failed: {info.get('Code', '')} {info.get('Message', '')}".strip()) from None

    def test(self, args: Dict[str, Any]) -> Any:
        if self.config.get("aws_endpoint_url"):
            return {"connected": True, "buckets": len(self.call("list_buckets").get("Buckets", []))}
        identity = self.session().client("sts", region_name=self.config.get("aws_region") or None).get_caller_identity()
        return {"connected": True, "account": identity["Account"], "arn": identity["Arn"]}

    def inspect(self, args: Dict[str, Any]) -> Any:
        limit = int_arg(args, "limit", DEFAULT_LIST_LIMIT)
        target = args.get("target")
        if not target and not self.config.get("bucket"):
            buckets = self.call("list_buckets").get("Buckets", [])
            return {"buckets": [bucket["Name"] for bucket in buckets[:limit]], **({"truncated": True} if len(buckets) > limit else {})}
        bucket, key = parse_uri(target or "", self.config.get("bucket"))
        if key and not key.endswith("/"):
            head = self.head(bucket, key)
            if head is not None:
                return self.describe(bucket, key, head)
            key += "/"
        return self.list_prefix(bucket, key, limit)

    def head(self, bucket: str, key: str) -> Optional[Dict[str, Any]]:
        """The object's metadata, or None when there is no such object."""
        return self.call("head_object", missing_ok=True, Bucket=bucket, Key=key)

    def list_prefix(self, bucket: str, prefix: str, limit: int) -> Dict[str, Any]:
        page = self.call("list_objects_v2", Bucket=bucket, Prefix=prefix, Delimiter="/", MaxKeys=limit)
        objects = [
            {"key": item["Key"], "size": item["Size"], "last_modified": item["LastModified"]}
            for item in page.get("Contents", [])
        ]
        prefixes = [item["Prefix"] for item in page.get("CommonPrefixes", [])]
        result: Dict[str, Any] = {"bucket": bucket, "prefix": prefix, "prefixes": prefixes, "objects": objects}
        if page.get("IsTruncated"):
            result["truncated"] = True
        return json_value(result)

    def describe(self, bucket: str, key: str, head: Dict[str, Any]) -> Dict[str, Any]:
        result: Dict[str, Any] = {
            "bucket": bucket,
            "key": key,
            "size": head.get("ContentLength"),
            "content_type": head.get("ContentType"),
            "last_modified": head.get("LastModified"),
            "etag": head.get("ETag"),
            **({"metadata": head["Metadata"]} if head.get("Metadata") else {}),
        }
        if key.lower().endswith(".parquet"):
            parquet = self.parquet(bucket, key, head)
            result["row_count"] = parquet.metadata.num_rows
            result["columns"] = [{"name": field.name, "type": str(field.type), "nullable": field.nullable} for field in parquet.schema_arrow]
        return json_value(result)

    def reader(self, bucket: str, key: str, head: Dict[str, Any]) -> RangeReader:
        return RangeReader(self.call, bucket, key, head, self.download_cap())

    def download_cap(self) -> int:
        return int(self.config.get("max_download_bytes") or DEFAULT_MAX_DOWNLOAD_BYTES)

    def parquet(self, bucket: str, key: str, head: Dict[str, Any]) -> Any:
        import pyarrow.parquet as pq

        return pq.ParquetFile(io.BufferedReader(self.reader(bucket, key, head), buffer_size=1 << 20))

    def pull(self, args: Dict[str, Any]) -> Any:
        if not args.get("resource"):
            raise DriverError("pull needs a resource: an object (s3://bucket/key); list prefixes with inspect")
        bucket, key = parse_uri(args["resource"], self.config.get("bucket"))
        if not key or key.endswith("/"):
            raise DriverError(f"{args['resource']} is a bucket or prefix; list it with inspect")
        head = self.head(bucket, key)
        if head is None:
            raise DriverError(f"No object s3://{bucket}/{key}")
        limit = int_arg(args, "limit", DEFAULT_PULL_LIMIT)
        output_file = args.get("output_file")
        if key.lower().endswith(TABLE_SUFFIXES) and (not output_file or str(output_file).endswith(TABLE_SUFFIXES)):
            columns, rows = self.sample(bucket, key, head, limit + 1)
            return table_result(self.connection, self.cwd, columns, rows[:limit], len(rows) > limit, output_file)
        return self.download(bucket, key, head, output_file)

    def sample(self, bucket: str, key: str, head: Dict[str, Any], count: int) -> Tuple[List[str], List[Any]]:
        """The first `count` rows of a Parquet or CSV object."""
        if key.lower().endswith(".parquet"):
            parquet = self.parquet(bucket, key, head)
            columns = parquet.schema_arrow.names
            rows: List[Any] = []
            for batch in parquet.iter_batches(batch_size=min(count, 10_000)):
                rows.extend(zip(*(column.to_pylist() for column in batch.columns)))
                if len(rows) >= count:
                    break
            return columns, rows[:count]
        body = io.BufferedReader(self.reader(bucket, key, head), buffer_size=1 << 20)
        reader = csv.reader(io.TextIOWrapper(body, encoding="utf-8", newline=""))
        columns = next(reader, [])
        rows = []
        for row in reader:
            rows.append(row)
            if len(rows) >= count:
                break
        return columns, rows

    def download(self, bucket: str, key: str, head: Dict[str, Any], output_file: Optional[str]) -> Dict[str, Any]:
        size, cap = head["ContentLength"], self.download_cap()
        if size > cap:
            raise DriverError(f"s3://{bucket}/{key} is {size:,} bytes, over the {cap:,}-byte download cap; raise config.max_download_bytes to pull it")
        path = workspace_data_path(self.cwd, output_file or self.default_download(key))
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "xb", opener=private_data_file) as handle:
            try:
                shutil.copyfileobj(self.reader(bucket, key, head), handle, DOWNLOAD_CHUNK_BYTES)
            except BaseException:
                handle.close()
                os.remove(path)
                raise
        result: Dict[str, Any] = {"file": os.path.relpath(path, self.cwd), "size": os.path.getsize(path)}
        with open(path, "rb") as handle:
            head = handle.read(PREVIEW_BYTES + 1)
        try:
            text = head.decode("utf-8")
        except UnicodeDecodeError:
            return result
        return {**result, "preview": text[:PREVIEW_BYTES], **({"preview_truncated": True} if len(head) > PREVIEW_BYTES else {})}

    def default_download(self, key: str) -> str:
        spill = data_file(self.connection, self.cwd, None)
        name = re.sub(r"[^A-Za-z0-9_.-]", "_", key.rsplit("/", 1)[-1]) or "object"
        return f"{spill[: -len('.parquet')]}-{name}"

    def push(self, args: Dict[str, Any]) -> Any:
        action, payload, dry_run = args.get("action"), args.get("payload"), bool(args.get("dry_run"))
        if not isinstance(payload, dict):
            raise DriverError(f"s3 push {action!r} needs an object payload")
        if action == "put_object":
            return self.put_object(payload, dry_run)
        if action == "copy_object":
            return self.copy_object(payload, dry_run)
        if action == "delete_object":
            return self.delete_object(payload, dry_run)
        raise DriverError(f"s3 push supports put_object, copy_object and delete_object (got {action!r})")

    def object_arg(self, payload: Dict[str, Any], name: str) -> Tuple[str, str]:
        bucket, key = parse_uri(payload.get(name), self.config.get("bucket"))
        if not key or key.endswith("/"):
            raise DriverError(f"payload.{name} must name an object (s3://bucket/key), not {payload.get(name)!r}")
        return bucket, key

    def put_object(self, payload: Dict[str, Any], dry_run: bool) -> Any:
        bucket, key = self.object_arg(payload, "key")
        if payload.get("file") is not None:
            path = workspace_data_path(self.cwd, payload["file"])
            if not os.path.isfile(path):
                raise DriverError(f"No file {payload['file']} in the workspace")
            size = os.path.getsize(path)
        elif isinstance(payload.get("content"), str):
            path, body = None, payload["content"].encode("utf-8")
            size = len(body)
        else:
            raise DriverError("put_object needs payload.file (a workspace path) or payload.content (text)")
        uri = f"s3://{bucket}/{key}"
        if dry_run:
            existing = self.head(bucket, key)
            return {"dry_run": True, "action": "put_object", "uri": uri, "size": size, "overwrites": existing is not None}
        extra = {"ContentType": payload["content_type"]} if payload.get("content_type") else {}
        if path:
            self.call("upload_file", Filename=path, Bucket=bucket, Key=key, ExtraArgs=extra or None)
        else:
            self.call("put_object", Bucket=bucket, Key=key, Body=body, **extra)
        return {"uploaded": uri, "size": size}

    def copy_object(self, payload: Dict[str, Any], dry_run: bool) -> Any:
        (source_bucket, source_key), (bucket, key) = self.object_arg(payload, "source"), self.object_arg(payload, "destination")
        source, destination = f"s3://{source_bucket}/{source_key}", f"s3://{bucket}/{key}"
        head = self.head(source_bucket, source_key)
        if head is None:
            raise DriverError(f"No object {source}")
        if dry_run:
            existing = self.head(bucket, key)
            return {"dry_run": True, "action": "copy_object", "source": source, "destination": destination, "size": head["ContentLength"], "overwrites": existing is not None}
        self.call("copy", CopySource={"Bucket": source_bucket, "Key": source_key}, Bucket=bucket, Key=key)
        return {"copied": source, "to": destination, "size": head["ContentLength"]}

    def delete_object(self, payload: Dict[str, Any], dry_run: bool) -> Any:
        bucket, key = self.object_arg(payload, "key")
        uri = f"s3://{bucket}/{key}"
        head = self.head(bucket, key)
        if head is None:
            raise DriverError(f"No object {uri}")
        if dry_run:
            return {"dry_run": True, "action": "delete_object", "uri": uri, "size": head["ContentLength"], "last_modified": json_value(head.get("LastModified"))}
        self.call("delete_object", Bucket=bucket, Key=key)
        return {"deleted": uri}


if __name__ == "__main__":
    serve(S3Driver)

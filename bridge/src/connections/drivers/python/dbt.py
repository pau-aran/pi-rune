# Adapted from DataHub (https://github.com/datahub-project/datahub), Apache License 2.0,
# (c) 2015 LinkedIn Corp.:
#   metadata-ingestion/src/datahub/ingestion/source/dbt/dbt_core.py (DBTCoreConfig paths, DBTRunResult, load_run_results)
#   metadata-ingestion/src/datahub/ingestion/source/dbt/dbt_common.py (node naming)
#   metadata-ingestion/src/datahub/ingestion/source/dbt/dbt_artifacts.py (artifact loading)
# Modified for Daisy Bloom: a connection registry driver on the engineer's local `dbt` CLI and its
# `target/` artifacts, without DataHub's entity model, dbt Cloud, lineage, emitters or telemetry.
"""dbt: a local dbt Core project, through its `dbt` CLI and `target/` artifacts.

Config: `project_dir` (default the workspace; relative to it), `profiles_dir` (default `~/.dbt/`;
never discovered in the project), `profile`, `target`, `dbt_bin` (the `dbt` executable, or an argument
list such as `["uvx", "--from", "dbt-core", "--with", "dbt-postgres", "dbt"]`; default `dbt`).

- `test`: `dbt debug`, which checks the project, the profile and the warehouse connection.
- `inspect`: no target summarises `target/manifest.json` (running `dbt parse` when there is none);
  a target (a model, seed, snapshot or test name, `source_name.table`, or a unique id) describes
  that node: relation, columns (typed from `catalog.json` when `dbt docs generate` made one),
  upstream and downstream nodes, tests and its SQL.
- `pull`: `resource` `run_results` summarises the last run's `run_results.json`; any other
  resource names a node and answers its compiled SQL (`dbt compile --select`).
- `push`: action `run`, `test` or `build` (or `dbt_run`, …), payload a selection (`"orders+"`) or
  `{ select, exclude, full_refresh, vars }`. `dry_run` lists the nodes it would run (`dbt ls`).
"""

import json
import os
import subprocess
from collections import Counter
from typing import Any, Dict, List, Optional

from base import DEFAULT_LIST_LIMIT, Driver, DriverError, int_arg
from protocol import serve

OUTPUT_TAIL = 3_000
# The resource types each push action runs, for its dry run's `dbt ls`.
ACTION_RESOURCES = {
    "run": ("model",),
    "test": ("test", "unit_test"),
    "build": ("model", "seed", "snapshot", "test", "unit_test"),
}
# dbt_core.py `DBTRunResult.has_success_status`, plus the statuses that are not failures.
OK_STATUSES = ("pass", "success", "skipped", "warn", "no-op")


def selection(value: Any, name: str) -> List[str]:
    """A dbt selection as arguments: a string of space-separated selectors, or a list of them."""
    items = value.split() if isinstance(value, str) else value if isinstance(value, list) else None
    if items is None or not all(isinstance(item, str) and item for item in items):
        raise DriverError(f"payload.{name} must be a selector string or a list of them")
    if any(item.startswith("-") for item in items):
        raise DriverError(f"payload.{name} holds selectors, not dbt flags")
    return items


def tail(text: str) -> str:
    return text.strip()[-OUTPUT_TAIL:]


class DbtDriver(Driver):
    platform = "dbt"

    def __init__(self, config: Dict[str, Any], connection: str, cwd: str) -> None:
        super().__init__(config, connection, cwd)
        self.project_dir = os.path.abspath(os.path.join(cwd, str(config.get("project_dir") or ".")))
        if not os.path.isfile(os.path.join(self.project_dir, "dbt_project.yml")):
            raise DriverError(f"No dbt_project.yml in {self.project_dir}; set config.project_dir")
        self.target_dir = os.path.join(self.project_dir, "target")

    def dbt(self, command: List[str], quiet: bool = False) -> subprocess.CompletedProcess:
        """Run `dbt <command>` on the project with the connection's profile and target."""
        binary = self.config.get("dbt_bin") or "dbt"
        argv = [binary] if isinstance(binary, str) else [str(part) for part in binary]
        argv += ["--no-use-colors", "--no-send-anonymous-usage-stats", *(["--quiet"] if quiet else []), *command, "--project-dir", self.project_dir]
        profiles_dir = self.config.get("profiles_dir") or os.path.expanduser("~/.dbt")
        argv += ["--profiles-dir", os.path.abspath(os.path.join(self.cwd, str(profiles_dir)))]
        for name in ("profile", "target"):
            if self.config.get(name):
                argv += [f"--{name}", str(self.config[name])]
        try:
            return subprocess.run(argv, cwd=self.project_dir, stdin=subprocess.DEVNULL, capture_output=True, text=True)
        except FileNotFoundError:
            raise DriverError(f"Could not run {argv[0]}: install dbt or set config.dbt_bin") from None

    def checked(self, command: List[str], quiet: bool = False) -> str:
        done = self.dbt(command, quiet)
        if done.returncode != 0:
            raise DriverError(f"dbt {command[0]} failed (exit {done.returncode}):\n{tail(done.stdout + done.stderr)}")
        return done.stdout

    def artifact(self, name: str) -> Optional[Dict[str, Any]]:
        path = os.path.join(self.target_dir, name)
        if not os.path.isfile(path):
            return None
        with open(path, encoding="utf-8") as handle:
            return json.load(handle)

    def manifest(self) -> Dict[str, Any]:
        manifest = self.artifact("manifest.json")
        if manifest is None:
            self.checked(["parse"], quiet=True)
            manifest = self.artifact("manifest.json")
        if manifest is None:
            raise DriverError(f"dbt parse wrote no manifest.json in {self.target_dir}")
        return manifest

    def test(self, args: Dict[str, Any]) -> Any:
        output = self.checked(["debug"])
        return {"connected": True, "project_dir": self.project_dir, "output": tail(output)}

    def inspect(self, args: Dict[str, Any]) -> Any:
        manifest = self.manifest()
        if args.get("target"):
            return self.describe(manifest, self.find(manifest, str(args["target"])))
        limit = int_arg(args, "limit", DEFAULT_LIST_LIMIT)
        nodes = list(manifest.get("nodes", {}).values())
        models = [node for node in nodes if node.get("resource_type") == "model"]
        sources = list(manifest.get("sources", {}).values())
        metadata = manifest.get("metadata", {})
        result: Dict[str, Any] = {
            "project": metadata.get("project_name"),
            "dbt_version": metadata.get("dbt_version"),
            "adapter_type": metadata.get("adapter_type"),
            "generated_at": metadata.get("generated_at"),
            "counts": dict(Counter(node.get("resource_type") for node in [*nodes, *sources])),
            "models": [
                {"name": node["name"], "materialized": node.get("config", {}).get("materialized"), "relation": relation(node), "path": node.get("original_file_path")}
                for node in models[:limit]
            ],
            "sources": [{"name": f"{node['source_name']}.{node['name']}", "relation": relation(node)} for node in sources[:limit]],
        }
        if len(models) > limit or len(sources) > limit:
            result["truncated"] = True
        return result

    def find(self, manifest: Dict[str, Any], target: str) -> Dict[str, Any]:
        """The node `target` names: a unique id, a node name, or `source_name.table` for a source."""
        everything = {**manifest.get("nodes", {}), **manifest.get("sources", {})}
        if target in everything:
            return everything[target]
        matches = [
            node
            for node in everything.values()
            if target in (node.get("name"), f"{node.get('source_name')}.{node.get('name')}" if node.get("resource_type") == "source" else None)
        ]
        if len(matches) == 1:
            return matches[0]
        if matches:
            raise DriverError(f"{target} names several nodes; use a unique id: {', '.join(node['unique_id'] for node in matches)}")
        raise DriverError(f"No dbt node named {target}; inspect without a target lists the models")

    def describe(self, manifest: Dict[str, Any], node: Dict[str, Any]) -> Dict[str, Any]:
        unique_id = node["unique_id"]
        catalog = self.artifact("catalog.json") or {}
        catalog_node = {**catalog.get("nodes", {}), **catalog.get("sources", {})}.get(unique_id, {})
        typed = {name.lower(): column for name, column in catalog_node.get("columns", {}).items()}
        names = list(dict.fromkeys([*node.get("columns", {}), *(column["name"] for column in typed.values())]))
        columns = []
        for name in names:
            declared, found = node.get("columns", {}).get(name, {}), typed.get(name.lower(), {})
            column = {"name": name, "type": found.get("type") or declared.get("data_type")}
            if declared.get("description"):
                column["description"] = declared["description"]
            columns.append(column)
        children = manifest.get("child_map", {}).get(unique_id, [])
        result: Dict[str, Any] = {
            "unique_id": unique_id,
            "resource_type": node.get("resource_type"),
            "relation": relation(node),
            "materialized": node.get("config", {}).get("materialized"),
            "path": node.get("original_file_path"),
            "description": node.get("description") or None,
            "columns": columns,
            "depends_on": node.get("depends_on", {}).get("nodes", []),
            "children": [child for child in children if not child.startswith("test.")],
            "tests": [child for child in children if child.startswith("test.")],
        }
        for key in ("raw_code", "compiled_code"):
            if node.get(key):
                result[key] = node[key]
        return {key: value for key, value in result.items() if value is not None}

    def pull(self, args: Dict[str, Any]) -> Any:
        resource = args.get("resource")
        if not resource:
            raise DriverError("pull needs a resource: run_results, or a node whose compiled SQL to fetch")
        if resource == "run_results":
            return self.run_results(int_arg(args, "limit", DEFAULT_LIST_LIMIT))
        node = self.find(self.manifest(), str(resource))
        if node.get("resource_type") == "source":
            raise DriverError(f"{resource} is a source; it has no SQL to compile")
        # dbt compile can execute project SQL through macros; a pull only reads artifacts.
        if not node.get("compiled_code"):
            raise DriverError(f"No compiled SQL for {resource}; compile or build it before pulling")
        return {"unique_id": node["unique_id"], "relation": relation(node), "compiled_code": node["compiled_code"]}

    def run_results(self, limit: int) -> Dict[str, Any]:
        """`run_results.json`, in the terms of DataHub's `DBTRunResult`."""
        run = self.artifact("run_results.json")
        if run is None:
            raise DriverError(f"No run_results.json in {self.target_dir}: nothing has run yet")
        results = [
            {
                key: result.get(key)
                for key in ("unique_id", "status", "execution_time", "message", "failures")
                if result.get(key) is not None
            }
            for result in run.get("results", [])
        ]
        metadata = run.get("metadata", {})
        summary: Dict[str, Any] = {
            "command": run.get("args", {}).get("which"),
            "generated_at": metadata.get("generated_at"),
            "invocation_id": metadata.get("invocation_id"),
            "elapsed_time": run.get("elapsed_time"),
            "statuses": dict(Counter(result.get("status") for result in results)),
            "results": results[:limit],
        }
        if len(results) > limit:
            summary["truncated"] = True
        return summary

    def push(self, args: Dict[str, Any]) -> Any:
        action = str(args.get("action") or "").removeprefix("dbt_")
        if action not in ACTION_RESOURCES:
            raise DriverError(f"dbt push supports run, test and build (got {args.get('action')!r})")
        payload = args.get("payload")
        options = {"select": payload} if isinstance(payload, (str, list)) else payload if isinstance(payload, dict) else {}
        flags: List[str] = []
        for name in ("select", "exclude"):
            if options.get(name):
                flags += [f"--{name}", *selection(options[name], name)]
        variables = ["--vars", json.dumps(options["vars"])] if options.get("vars") else []
        if args.get("dry_run"):
            listed = self.checked(["ls", *flags, *variables, "--output", "json", "--output-keys", "unique_id", "resource_type"], quiet=True)
            nodes = [json.loads(line) for line in listed.splitlines() if line.startswith("{")]
            would_run = [node["unique_id"] for node in nodes if node.get("resource_type") in ACTION_RESOURCES[action]]
            return {"dry_run": True, "command": f"dbt {' '.join([action, *flags])}", "nodes": would_run}
        if options.get("full_refresh") and action != "test":
            flags.append("--full-refresh")
        done = self.dbt([action, *flags, *variables])
        if done.returncode not in (0, 1):
            raise DriverError(f"dbt {action} failed (exit {done.returncode}):\n{tail(done.stdout + done.stderr)}")
        summary = self.run_results(DEFAULT_LIST_LIMIT)
        failed = [result for result in summary["results"] if result.get("status") not in OK_STATUSES]
        if done.returncode != 0 or failed:
            lines = [f"{result['unique_id']}: {result.get('status')} {result.get('message') or ''}".strip() for result in failed]
            raise DriverError(f"dbt {action} failed: {summary['statuses']}\n" + "\n".join(lines or [tail(done.stdout + done.stderr)]))
        return {**summary, "command": f"dbt {' '.join([action, *flags])}"}


def relation(node: Dict[str, Any]) -> Optional[str]:
    """Where the node lives in the warehouse: dbt's `relation_name`, else DataHub's naming
    (`database.schema.<alias | identifier | name>`)."""
    if node.get("relation_name"):
        return str(node["relation_name"]).replace('"', "").replace("`", "")
    if node.get("resource_type") in ("test", "unit_test") or not node.get("schema"):
        return None
    name = node.get("alias") or node.get("identifier") or node.get("name")
    return ".".join(part for part in (node.get("database"), node.get("schema"), name) if part)


if __name__ == "__main__":
    serve(DbtDriver)

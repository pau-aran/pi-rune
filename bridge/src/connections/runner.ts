// Runs one operation of a connection's driver. Python drivers run as
// `uv run --quiet --no-config --no-project --with <deps> <script>`: the request envelope `{ op, connection, config, args }`
// goes to stdin and the last stdout line is the answer `{ ok, data, error }`. uv caches each
// platform's environment, so the platforms' libraries never meet. TypeScript drivers (REST, MCP)
// are called in process with the same envelope.

import { join, resolve } from "node:path";
import { isVirtualBunfsPath, writeFileIfChanged } from "../pi/rune-env";
import { CATALOG, validateConfig } from "./catalog";
import base from "./drivers/python/base.py" with { type: "text" };
import bigquery from "./drivers/python/bigquery.py" with { type: "text" };
import databricks from "./drivers/python/databricks_driver.py" with { type: "text" };
import dbt from "./drivers/python/dbt.py" with { type: "text" };
import postgres from "./drivers/python/postgres.py" with { type: "text" };
import protocol from "./drivers/python/protocol.py" with { type: "text" };
import s3 from "./drivers/python/s3.py" with { type: "text" };
import snowflake from "./drivers/python/snowflake_driver.py" with { type: "text" };
import sqlBase from "./drivers/python/sql_base.py" with { type: "text" };
import { expandConfig } from "./store";
import type { Catalog, Connection, DriverContext, DriverResult, Operation } from "./types";

/**
 * The Python driver files by name, embedded so a compiled bridge can write them out to run them.
 * A driver unit adds its files here as `import x from "./drivers/python/x.py" with { type: "text" }`.
 */
const PYTHON_SOURCES: Record<string, string> = {
  "protocol.py": protocol,
  "base.py": base,
  "sql_base.py": sqlBase,
  "postgres.py": postgres,
  "s3.py": s3,
  "dbt.py": dbt,
  "snowflake_driver.py": snowflake,
  "bigquery.py": bigquery,
  "databricks_driver.py": databricks,
};

export type RunContext = DriverContext & { stateDirectory?: string; catalog?: Catalog };

export async function runDriver(connection: Connection, op: Operation, args: Record<string, unknown>, context: RunContext): Promise<DriverResult> {
  const spec = (context.catalog ?? CATALOG)[connection.platform];
  if (!spec) return { ok: false, error: `Daisy Bloom has no ${connection.platform} driver yet.` };
  const expanded = expandConfig(connection.config, context.env);
  if (!expanded.ok) return { ok: false, error: `${connection.id}: environment variables not set: ${expanded.missing.join(", ")}` };
  const problems = validateConfig(spec, expanded.config);
  if (problems.length > 0) return { ok: false, error: `${connection.id}: ${problems.join("; ")}` };
  const request = { op, connection: connection.id, config: expanded.config, args };
  const policyNote = op === "inspect" ? connection.policy_note : undefined;
  const withPolicyNote = (result: DriverResult): DriverResult =>
    result.ok && policyNote ? { ...result, policy_note: policyNote } : result;
  try {
    context.signal?.throwIfAborted();
    if (spec.driver.kind === "ts") return withPolicyNote(await (await spec.driver.load()).run(request, context));
    const script = join(pythonDirectory(context.stateDirectory), spec.driver.script);
    const command = ["uv", "run", "--quiet", "--no-config", "--no-project", ...spec.driver.deps.flatMap((dep) => ["--with", dep]), script];
    return withPolicyNote(await runProcess(command, JSON.stringify(request), context));
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Run `command` with `input` on stdin and read its answer from the last stdout line. */
export async function runProcess(command: string[], input: string, context: DriverContext): Promise<DriverResult> {
  let child: Bun.Subprocess<"pipe", "pipe", "pipe">;
  try {
    child = Bun.spawn(command, { cwd: context.cwd, env: context.env, stdin: "pipe", stdout: "pipe", stderr: "pipe", signal: context.signal });
  } catch {
    return { ok: false, error: `Could not start ${command[0]}; Python drivers need uv (https://docs.astral.sh/uv/) on PATH.` };
  }
  child.stdin.write(input);
  child.stdin.end();
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  const last = stdout.trimEnd().split("\n").at(-1) ?? "";
  try {
    const answer = JSON.parse(last) as DriverResult;
    if (answer.ok === true || (answer.ok === false && typeof answer.error === "string")) return answer;
  } catch {
    // Not an answer: report the process's own output below.
  }
  return { ok: false, error: `Driver exited with code ${code}: ${(stderr || stdout).trim().slice(-2000)}` };
}

// A compiled bridge cannot run files from its virtual filesystem: write them out first.
function pythonDirectory(stateDirectory: string | undefined): string {
  if (!isVirtualBunfsPath(import.meta.dir)) return resolve(import.meta.dir, "drivers", "python");
  if (!stateDirectory) throw new Error("A compiled bridge needs a state directory to run Python drivers.");
  const directory = join(stateDirectory, "connections", "python");
  for (const [name, source] of Object.entries(PYTHON_SOURCES)) writeFileIfChanged(directory, join(directory, name), source, 0o644);
  return directory;
}

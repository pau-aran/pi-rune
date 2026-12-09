// The connection registry's shared shapes (`docs/connections-plan.md` §3, §4).

export const PLATFORMS = ["snowflake", "postgres", "bigquery", "databricks", "dbt", "s3", "airflow", "mcp"] as const;
export type PlatformId = (typeof PLATFORMS)[number];

/**
 * - `read-only`: `push` is denied before the driver runs.
 * - `confirm-writes` (default): `push` runs its dry run when the driver has one, then asks the person.
 * - `full`: `push` runs directly.
 */
export const POLICIES = ["read-only", "confirm-writes", "full"] as const;
export type Policy = (typeof POLICIES)[number];

/** `dev`, `staging`, `prod`, …: shown to the person as a badge, not interpreted. */
export type Env = string;

/** One entry of a `connections.json`, after defaults. Only global config may hold `${ENV_VAR}` references. */
export type Connection = {
  id: string;
  platform: PlatformId;
  label?: string;
  stage?: string;
  env: Env;
  policy: Policy;
  policy_note?: string;
  config: Record<string, unknown>;
};

export type Operation = "test" | "inspect" | "pull" | "push";

/** What a driver receives: the JSON envelope a Python driver reads from stdin. `connection` is the connection's id. */
export type DriverRequest = { op: Operation; connection: string; config: Record<string, unknown>; args: Record<string, unknown> };

/** What a driver answers: the JSON envelope a Python driver writes as its last stdout line. */
/** Operation output, with any inspect policy note kept separate from driver data. */
export type DriverResult = { ok: true; data: unknown; policy_note?: string } | { ok: false; error: string };

/** Where a driver runs: the workspace (pulls spill to `<cwd>/.daisy-bloom/data/`) and the caller's environment. */
export type DriverContext = { cwd: string; env: NodeJS.ProcessEnv; signal?: AbortSignal };

/** A driver written in TypeScript (REST APIs, MCP). Python drivers speak the same envelope over stdio. */
export type Driver = { run(request: DriverRequest, context: DriverContext): Promise<DriverResult> };

/** A `config` key of a platform, as DataHub's `RecipeForm` describes it. */
export type FieldSpec = { name: string; required?: boolean; secret?: boolean; label?: string; placeholder?: string; hint?: string };

/** A platform's driver and its config fields (`catalog.ts`). */
export type PlatformSpec = {
  label: string;
  driver:
    /** `drivers/python/<script>`, run with `uv run --with <deps>`. */
    | { kind: "python"; script: string; deps: string[] }
    | { kind: "ts"; load: () => Promise<Driver> };
  fields: FieldSpec[];
  login?: { label: string; hint: string };
  /** Whether `push` with `dry_run: true` previews the change (`EXPLAIN`, a plan) without writing. */
  dryRun: boolean;
};

export type Catalog = Partial<Record<PlatformId, PlatformSpec>>;

/** A connection as the agent and `daisy-bloom connections list` see it: no config, so no secrets. */
export type ConnectionSummary = Pick<Connection, "id" | "platform" | "stage" | "env" | "policy" | "policy_note"> & {
  capabilities: string[];
};

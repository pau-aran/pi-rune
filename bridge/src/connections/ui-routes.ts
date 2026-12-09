// Basic-authenticated Settings routes. The Pi agent routes have a separate contract and token.
import { isAbsolute, resolve } from "node:path";
import type { EventBus } from "../events";
import { requestDirectory } from "../local/git";
import type { Route } from "../routes/workspace";
import { CATALOG, connectionFieldHasUrlCredentials, connectionHost, connectionTarget, hasConnectionSecret, validateConfig } from "./catalog";
import { runDriver, type RunContext } from "./runner";
import {
  connectionFiles, deleteGlobalConnection, expandConfig, globalConnectionFile, GLOBAL_ONLY_KEYS,
  loadConnections, readGlobalRaw, upsertGlobalConnection, type ConnectionOrigin,
} from "./store";
import type { Catalog, Connection, PlatformId } from "./types";

type LastTest =
  | { status: "connected"; checkedAt: number; summary?: string }
  | { status: "failed"; checkedAt: number; error: string };
type ConnectionCheck =
  | { type: "checking"; lastTest?: LastTest }
  | { type: "finished"; lastTest: LastTest };
type ConnectionCheckEvent = { type: "start" } | { type: "finish"; started: ConnectionCheck; lastTest: LastTest };
type ConnectionLoginResult =
  | { ok: true; message?: string; data?: unknown }
  | { ok: false; message?: string; error?: string };

/** A Settings sign-in hook; the context includes cancellation on bridge shutdown. */
export type ConnectionLoginHandler = (connection: Connection, context: RunContext) => Promise<ConnectionLoginResult>;

const UI_PREFIX = "/api/pi/connections";
const ENV_REFERENCE = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/;

// A newer check, a save or a delete supersedes a pending completion.
function stepConnectionCheck(state: ConnectionCheck | undefined, event: ConnectionCheckEvent): ConnectionCheck | undefined {
  if (event.type === "start") return { type: "checking", lastTest: state?.lastTest };
  return state === event.started ? { type: "finished", lastTest: event.lastTest } : state;
}

/** Expose editable global connections and check the effective workspace connections on demand. */
export function createConnectionUiRoutes(
  stateDirectory: string | undefined,
  catalog: Catalog,
  shutdown: AbortSignal,
  events?: EventBus,
  loginHandler?: ConnectionLoginHandler,
): Route[] {
  const checks = new Map<string, Map<string, ConnectionCheck>>();
  const updated = (id: string) => events?.publishExtension("connections.updated", { id });
  const platforms = Object.entries(catalog).map(([id, { label, fields, dryRun, login }]) => ({
    id, label, fields, dryRun, login, globalOnlyKeys: GLOBAL_ONLY_KEYS[id] ?? [],
  }));

  function list(request: Request): Response {
    const cwd = connectionDirectory(request);
    const globalFile = globalConnectionFile(stateDirectory);
    const projectFile = connectionFiles(cwd, stateDirectory, process.env).at(-1)!;
    const { connections, origins, errors } = loadConnections(cwd, stateDirectory);
    return Response.json({
      globalFile: globalFile ?? null, projectFile, platforms, errors,
      connections: connections.map((connection) => {
        const origin = origins.get(connection.id)!;
        return connectionView(connection, origin, catalog, checks.get(connection.id)?.get(cwd)?.lastTest);
      }),
      discovered: { databricksProfiles: [], awsProfiles: [], gcloudProject: undefined },
    }, { headers: { "cache-control": "no-store" } });
  }

  async function save(request: Request, updatingId?: string): Promise<Response> {
    const file = globalConnectionFile(stateDirectory);
    if (!file) return connectionError(400, "No global connections file is configured.");
    const body: unknown = await request.json().catch(() => undefined);
    if (!isRecord(body)) return connectionError(400, "Expected a connection object.");
    const { keepSecrets, ...entry } = body;
    if (keepSecrets !== undefined && (!Array.isArray(keepSecrets) || !keepSecrets.every((key) => typeof key === "string"))) {
      return connectionError(400, "keepSecrets must be an array of field names.");
    }
    if (updatingId !== undefined && entry.id !== undefined && entry.id !== updatingId) {
      return connectionError(400, "Connection id must match the request path.");
    }
    try {
      if (updatingId !== undefined) {
        entry.id = updatingId;
        if (!readGlobalRaw(file).some(({ id }) => id === updatingId)) return connectionError(404, "Global connection not found.");
      }
      const result = upsertGlobalConnection(file, entry, {
        createOnly: updatingId === undefined, keepSecrets,
        secretFields: [...secretFieldNames(entry.platform, catalog)],
      });
      if (result.status !== "saved") return connectionError(result.status === "duplicate" ? 409 : 400, result.error);
      checks.delete(result.connection.id);
      updated(result.connection.id);
      return Response.json({ connection: connectionView(result.connection, "global", catalog) }, { status: updatingId === undefined ? 201 : 200 });
    } catch {
      return connectionError(500, "Could not save global connections. Check the file format and permissions.");
    }
  }

  function remove(id: string): Response {
    const file = globalConnectionFile(stateDirectory);
    try {
      if (!file || !deleteGlobalConnection(file, id)) return connectionError(404, "Global connection not found.");
      checks.delete(id);
      updated(id);
      return new Response(null, { status: 204 });
    } catch {
      return connectionError(500, "Could not delete the global connection. Check the file format and permissions.");
    }
  }

  async function check(request: Request, id: string, operation: "test" | "login"): Promise<Response> {
    const cwd = connectionDirectory(request);
    const { connections } = loadConnections(cwd, stateDirectory);
    const connection = connections.find((entry) => entry.id === id);
    if (!connection) return connectionError(404, "Connection not found.");
    const scoped = checks.get(id) ?? new Map<string, ConnectionCheck>();
    const started = stepConnectionCheck(scoped.get(cwd), { type: "start" })!;
    scoped.set(cwd, started);
    checks.set(id, scoped);
    const env = process.env;
    const context = { cwd, env, stateDirectory, catalog, signal: AbortSignal.any([request.signal, shutdown]) };
    let result: ConnectionLoginResult;
    try {
      result = operation === "login"
        ? await (loginHandler ?? defaultConnectionLogin)(connection, context)
        : await runDriver(connection, "test", {}, context);
    } catch {
      result = { ok: false, error: "Could not complete the connection check." };
    }
    const checkedAt = Date.now();
    // Driver errors can contain credentials. Return the diagnostic to the caller, not the GET cache.
    const lastTest: LastTest = result.ok
      ? { status: "connected", checkedAt, summary: testSummary(result.data, connection, env, catalog) }
      : { status: "failed", checkedAt, error: operation === "login" ? "Sign-in failed." : "Connection test failed." };
    const current = checks.get(id)?.get(cwd);
    const next = stepConnectionCheck(current, { type: "finish", started, lastTest });
    if (next && next !== current) {
      scoped.set(cwd, next);
      updated(id);
    }
    return Response.json({ ...result, lastTest }, { headers: { "cache-control": "no-store" } });
  }

  function route(method: string, path: string, handle: (request: Request, id: string) => Response | Promise<Response>): Route {
    const pattern = new URLPattern({ pathname: UI_PREFIX + path });
    return {
      method, pattern,
      handle(request, server) {
        const url = new URL(request.url);
        const origin = request.headers.get("origin");
        if (method !== "GET" && origin !== null && origin !== url.origin) return connectionError(403, "Cross-origin connection changes are not allowed.");
        if (path === "/:id/test" || path === "/:id/login") server.timeout(request, 0);
        return handle(request, pattern.exec(url)?.pathname.groups.id ?? "");
      },
    };
  }

  return [
    route("GET", "", list),
    route("POST", "", (request) => save(request)),
    route("PUT", "/:id", save),
    route("DELETE", "/:id", (_, id) => remove(id)),
    route("POST", "/:id/test", (request, id) => check(request, id, "test")),
    route("POST", "/:id/login", (request, id) => check(request, id, "login")),
  ];
}

function connectionDirectory(request: Request): string {
  const url = new URL(request.url);
  const directory = url.searchParams.get("directory");
  return directory && isAbsolute(directory) ? resolve(directory) : requestDirectory(url);
}

function secretFieldNames(platform: unknown, catalog: Catalog): Set<string> {
  if (typeof platform !== "string") return new Set();
  const id = platform as PlatformId;
  const fields = [CATALOG, catalog].flatMap((source) => Object.hasOwn(source, id) ? source[id]?.fields ?? [] : []);
  return new Set(fields.filter(({ secret }) => secret).map(({ name }) => name));
}

function secretConfigEntries(config: Record<string, unknown>, fields: Set<string>) {
  return Object.entries(config).filter(([key, value]) => fields.has(key)
    || connectionFieldHasUrlCredentials(key, value));
}

function connectionView(connection: Connection, origin: ConnectionOrigin, catalog: Catalog, lastTest?: LastTest) {
  const { config, ...metadata } = connection;
  const spec = catalog[connection.platform];
  const secrets = new Map(secretConfigEntries(config, secretFieldNames(connection.platform, catalog)));
  const visible = Object.fromEntries(Object.entries(config).filter(([key, value]) => !secrets.has(key)
    || (typeof value === "string" && ENV_REFERENCE.test(value))));
  const secretKeys = [...secrets].filter(([, value]) => hasConnectionSecret(value)).map(([key]) => key);
  const invalid = spec ? validateConfig(spec, config) : [`No ${connection.platform} driver is available.`];
  return {
    ...metadata, label: metadata.label ?? connection.id, origin, editable: origin !== "project-only",
    config: visible, secretKeys, target: connectionTarget(connection), lastTest,
    invalid: invalid.length ? invalid : undefined,
  };
}

function testSummary(data: unknown, connection: Connection, env: NodeJS.ProcessEnv, catalog: Catalog): string | undefined {
  if (!isRecord(data)) return undefined;
  const host = typeof data.host === "string" ? connectionHost(data.host) : undefined;
  const parts = [data.user, host ?? data.database ?? data.project ?? data.account];
  const summary = parts.filter((value): value is string => typeof value === "string" && !!value).join(" · ");
  if (!summary) return undefined;
  const expanded = expandConfig(connection.config, env);
  const secrets = secretConfigEntries(expanded.ok ? expanded.config : connection.config, secretFieldNames(connection.platform, catalog));
  return secrets.some(([, value]) => includesSecret(summary, value)) ? undefined : summary;
}

function includesSecret(text: string, value: unknown): boolean {
  if (typeof value === "string") return !!value && text.includes(value);
  return value !== null && typeof value === "object" && Object.values(value).some((entry) => includesSecret(text, entry));
}

function defaultConnectionLogin(connection: Connection, context: RunContext): Promise<ConnectionLoginResult> {
  const expanded = expandConfig(connection.config, context.env);
  const config = expanded.ok ? expanded.config : connection.config;
  switch (connection.platform) {
    case "snowflake":
      if ((config.authentication_type || "EXTERNAL_BROWSER_AUTHENTICATOR") === "EXTERNAL_BROWSER_AUTHENTICATOR") {
        return runDriver(connection, "test", {}, context);
      }
      return Promise.resolve({ ok: false, message: "Choose external browser authentication for browser sign-in, or test your existing credentials." });
    case "databricks":
      if (config.auth_type === "external-browser") return runDriver(connection, "test", {}, context);
      return Promise.resolve({ ok: false, message: "Run databricks auth login --host <workspace_url> on the bridge host, then select the CLI profile and test again." });
    case "bigquery": return Promise.resolve({ ok: false, message: "Run gcloud auth application-default login on the bridge host, then test again." });
    case "s3": return Promise.resolve({ ok: false, message: "Run aws sso login --profile <aws_profile> on the bridge host, then test again." });
    default: return Promise.resolve({ ok: false, message: "Configure credentials and test this connection; browser sign-in is not supported." });
  }
}

function connectionError(status: number, message: string): Response {
  return Response.json({ message }, { status });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

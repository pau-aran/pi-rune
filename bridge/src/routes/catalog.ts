import { isAbsolute } from "node:path";
import { getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { EventBus } from "../events";
import type { components, paths } from "../opencode-api";
import {
  PiPoolClosedError,
  PiProcessError,
  PiProcessPool,
  PiRpcCommandError,
  type PiRpc,
  type PiSessionSummary,
} from "../pi/index";
import { isThinkingLevel, type ModelRef, type PiThinkingLevel } from "../catalog/map";
import { CatalogStore } from "../catalog/store";
import type { PiIntegration } from "../catalog/provider/catalog";
import { piMissingMessage } from "../pi/download";
import { piBuiltinCommands } from "../pi-commands";
import { createIntegrationRoutes } from "./integration";

type Schemas = components["schemas"];

export type CatalogSessionPool = {
  acquire: (sessionId: string, cwd: string) => Promise<Pick<PiRpc, "request"> & { release?: () => void }>;
  sessions: { list: (cwd?: string) => Promise<PiSessionSummary[]> };
};

export type CatalogRouteOptions = {
  events: EventBus;
  catalog?: CatalogStore;
  pool?: CatalogSessionPool;
  /** Resolve a session's project directory (e.g. from the session store for sessions not yet on disk). */
  resolveSessionCwd?: (sessionId: string) => string | undefined | Promise<string | undefined>;
  /** Integrations the bridge serves itself (the MCP catalog), listed after Pi's providers. */
  integrations?: () => PiIntegration[];
  retireWorkers?: () => Promise<void>;
};

export type CatalogRoute = {
  method: "GET" | "POST" | "DELETE";
  pattern: URLPattern;
  handle: (request: Request) => Response | Promise<Response>;
};

type GetJson<P extends keyof paths> = paths[P] extends {
  get: { responses: { 200: { content: { "application/json": infer T } } } };
} ? T : never;

/** Routes for Pi's provider, model, agent, command, and skill catalog plus session model switching. */
export function createCatalogRoutes(options: CatalogRouteOptions): CatalogRoute[] {
  const catalog = options.catalog ?? new CatalogStore();
  let defaultPool: PiProcessPool | undefined;
  const getPool = (): CatalogSessionPool => options.pool ?? (defaultPool ??= new PiProcessPool());
  const modelSwitchPattern = new URLPattern({ pathname: "/api/session/:sessionID/model" });

  function readRoute<P extends "/api/provider" | "/api/model" | "/api/model/default" | "/api/agent" | "/api/command" | "/api/skill">(
    pathname: P,
    select: (directory: string, snapshot: Awaited<ReturnType<CatalogStore["get"]>>) => GetJson<P>,
  ): CatalogRoute {
    return {
      method: "GET",
      pattern: new URLPattern({ pathname }),
      handle: async (request) => {
        const directory = locationDirectory(new URL(request.url));
        try {
          const snapshot = await catalog.get(directory);
          return Response.json(select(directory, snapshot));
        } catch (error) {
          return serviceUnavailable(error);
        }
      },
    };
  }

  return [
    ...createIntegrationRoutes(catalog, options.events, options.integrations, options.retireWorkers),
    readRoute("/api/provider", (directory, s) => ({ location: { directory }, data: s.providers })),
    readRoute("/api/model", (directory, s) => ({ location: { directory }, data: s.models })),
    readRoute("/api/model/default", (directory, s) => ({ location: { directory }, data: s.defaultModel })),
    readRoute("/api/agent", (directory, s) => ({ location: { directory }, data: [s.agent] })),
    readRoute("/api/command", (directory, s) => {
      const commands = s.skills.length && !s.commands.some(command => command.name === "skill")
        ? [...s.commands, { name: "skill", description: "Run a Pi skill: /skill <name> [arguments]" }]
        : s.commands;
      return { location: { directory }, data: [...commands, ...piBuiltinCommands(commands)] };
    }),
    readRoute("/api/skill", (directory, s) => ({ location: { directory }, data: s.skills })),
    {
      method: "POST",
      pattern: modelSwitchPattern,
      handle: async (request) => {
        const url = new URL(request.url);
        const rawSessionId = modelSwitchPattern.exec(url)?.pathname.groups.sessionID;
        if (!rawSessionId) return invalidRequest("Missing sessionID");
        const sessionID = decodeURIComponent(rawSessionId);

        const parsed = await parseModelSwitchBody(request);
        if ("error" in parsed) return invalidRequest(parsed.error);

        const pool = getPool();
        const cwd = await resolveCwd(sessionID, url, pool, options.resolveSessionCwd);
        if (cwd === undefined) return sessionNotFound(sessionID);

        try {
          const worker = await pool.acquire(sessionID, cwd);
          try {
            await applyModelSwitch(worker, parsed);
          } finally {
            worker.release?.();
          }
        } catch (error) {
          if (error instanceof PiRpcCommandError) return invalidRequest(error.detail);
          return serviceUnavailable(error);
        }

        const model: ModelRef = {
          id: parsed.id,
          providerID: parsed.providerID,
          ...(parsed.variant !== undefined ? { variant: parsed.variant } : {}),
        };
        catalog.invalidate(cwd);
        options.events.publish("session.model.selected", { sessionID, model }, sessionID);
        return new Response(null, { status: 204 });
      },
    },
    {
      // Daisy Bloom switches the agent before each prompt it sends now (`Server::apply_choice`). Pi has
      // one agent, `pi`, so there is nothing to switch.
      method: "POST",
      pattern: new URLPattern({ pathname: "/api/session/:sessionID/agent" }),
      handle: async (request) => {
        const body = await request.json().catch(() => undefined) as { agent?: unknown } | undefined;
        if (body?.agent !== "pi") return invalidRequest("Pi has one agent: pi");
        return new Response(null, { status: 204 });
      },
    },
    {
      // Daisy Bloom: Settings › Models saves its shown models as Pi's scope, as `/scoped-models`
      // does (exact `provider/id` entries; `null` when every model is shown clears the scope).
      method: "POST",
      pattern: new URLPattern({ pathname: "/api/pi/scoped-models" }),
      handle: async (request) => {
        const body = await request.json().catch(() => undefined) as { models?: unknown } | undefined;
        const models = body?.models;
        const valid = models === null || (Array.isArray(models) && models.every((m) => typeof m === "string"));
        if (!valid) return invalidRequest("models must be a list of provider/id or null");
        const settings = SettingsManager.create(process.cwd(), getAgentDir());
        settings.setEnabledModels(models === null ? undefined : models);
        await settings.flush();
        const [error] = settings.drainErrors();
        if (error) return Response.json({ message: `Could not save Pi's scoped models: ${error.error.message}` }, { status: 500 });
        catalog.invalidate();
        return new Response(null, { status: 204 });
      },
    },
  ];
}

async function resolveCwd(
  sessionID: string,
  url: URL,
  pool: CatalogSessionPool,
  resolveSessionCwd?: CatalogRouteOptions["resolveSessionCwd"],
): Promise<string | undefined> {
  if (resolveSessionCwd) {
    const resolved = await resolveSessionCwd(sessionID);
    if (resolved) return resolved;
  }
  const existing = (await pool.sessions.list()).find((s) => s.id === sessionID);
  if (existing) return existing.cwd;
  return resolveSessionCwd ? undefined : locationDirectory(url);
}

/** A model pick in Rune's `Model.Ref` shape, with the variant as Pi's thinking level. */
export type ModelSwitch = { id: string; providerID: string; variant?: PiThinkingLevel };

type ParsedModelSwitch = ModelSwitch | { error: string };

/** Switch a live Pi session to `model` and, when given, its thinking level. */
export async function applyModelSwitch(rpc: Pick<PiRpc, "request">, model: ModelSwitch): Promise<void> {
  await rpc.request({ type: "set_model", provider: model.providerID, modelId: model.id });
  if (model.variant !== undefined) await rpc.request({ type: "set_thinking_level", level: model.variant });
}

async function parseModelSwitchBody(request: Request): Promise<ParsedModelSwitch> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return { error: "Request body must be valid JSON" };
  }
  if (!body || typeof body !== "object" || !("model" in body)) {
    return { error: "Missing required field: model" };
  }
  return parseModelRef((body as { model?: unknown }).model);
}

/** Validate a `Model.Ref` from a request body; an empty or `default` variant keeps the model's default. */
export function parseModelRef(model: unknown): ParsedModelSwitch {
  if (!model || typeof model !== "object") return { error: "Field 'model' must be an object" };

  const { id, providerID, variant } = model as Record<string, unknown>;
  if (typeof id !== "string" || !id.trim()) return { error: "Field 'model.id' must be a non-empty string" };
  if (typeof providerID !== "string" || !providerID.trim()) {
    return { error: "Field 'model.providerID' must be a non-empty string" };
  }
  if (variant === undefined || variant === "" || variant === "default") {
    return { id, providerID };
  }
  if (typeof variant !== "string" || !isThinkingLevel(variant)) {
    return { error: `Unsupported thinking level: ${String(variant)}` };
  }
  return { id, providerID, variant };
}

function locationDirectory(url: URL): string {
  const requested = url.searchParams.get("location[directory]");
  return requested && isAbsolute(requested) ? requested : process.cwd();
}

function invalidRequest(message: string): Response {
  const body: Schemas["InvalidRequestErrorEncoded"] = { _tag: "InvalidRequestError", message };
  return Response.json(body, { status: 400 });
}

function sessionNotFound(sessionID: string): Response {
  const body: Schemas["SessionNotFoundErrorEncoded"] = {
    _tag: "SessionNotFoundError",
    sessionID,
    message: `Session not found: ${sessionID}`,
  };
  return Response.json(body, { status: 404 });
}

function serviceUnavailable(error: unknown): Response {
  const message = piMissingMessage() ?? (error instanceof PiPoolClosedError
      ? "Pi process pool is closed"
      : error instanceof PiProcessError
        ? "Pi process is unavailable"
        : "Pi catalog is unavailable");
  const body: Schemas["ServiceUnavailableErrorEncoded"] = { _tag: "ServiceUnavailableError", message };
  return Response.json(body, { status: 503 });
}

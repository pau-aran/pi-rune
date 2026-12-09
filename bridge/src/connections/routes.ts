// The Pi extension's side of the connection registry (`extension.ts`), as `browser/routes.ts`
// serves the browser tools: a Pi the bridge spawned proves its session with a token the bridge
// derived for that session, so the bridge's own Basic auth does not apply under `/daisy-bloom/connections/`.
//
// A push that needs the person's approval is asked by the bridge itself, as a form in the session's
// form dock (`Approval`, `translate/extension-ui.ts`). Only Daisy Bloom's form reply, behind the bridge's
// password, answers it: nothing under `/daisy-bloom/connections/` can approve a push. The approval
// belongs to the session's run when the push arrived: once that run stops or finishes, the push
// is aborted and no form opens.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { EventBus } from "../events";
import type { Route } from "../routes/workspace";
import type { Approval } from "../translate/extension-ui";
import { CATALOG, summarize } from "./catalog";
import { gatedPush, type PushOutcome } from "./policy";
import { runDriver } from "./runner";
import { loadConnections } from "./store";
import type { Catalog } from "./types";
import { createConnectionUiRoutes, type ConnectionLoginHandler } from "./ui-routes";

const AGENT_PREFIX = "/daisy-bloom/connections/";
/** How long a push waits for the person's answer before it counts as declined. */
const CONFIRM_TIMEOUT_MS = 10 * 60_000;

/** The person's approval for `sessionID`'s current run; undefined when it has no run going. */
export type Approvals = (sessionID: string) => Approval | undefined;

type Body = Record<string, unknown> & { cwd: string; connection?: unknown };

/** Register the session-token agent routes and Basic-authenticated Settings routes. */
export function createConnections(
  stateDirectory: string | undefined,
  approvals: Approvals,
  eventsOrCatalog?: EventBus | Catalog,
  catalog: Catalog = CATALOG,
  options: { loginHandler?: ConnectionLoginHandler } = {},
) {
  // The original agent-only callers passed the catalog in the third slot.
  const events = eventsOrCatalog && "publishExtension" in eventsOrCatalog ? eventsOrCatalog : undefined;
  if (eventsOrCatalog && !("publishExtension" in eventsOrCatalog)) catalog = eventsOrCatalog;
  const secret = randomBytes(32);
  const token = (sessionID: string) => createHmac("sha256", secret).update(sessionID).digest("hex");
  const shutdown = new AbortController();

  function agentSession(request: Request): string | undefined {
    const sessionID = request.headers.get("x-daisy-bloom-session") ?? "";
    const provided = request.headers.get("authorization")?.match(/^Bearer ([0-9a-f]{64})$/)?.[1];
    if (!sessionID || !provided) return undefined;
    return timingSafeEqual(Buffer.from(provided), Buffer.from(token(sessionID))) ? sessionID : undefined;
  }

  function agentRoute(path: string, handle: (body: Body, sessionID: string, request: Request) => unknown): Route {
    return {
      method: "POST",
      pattern: new URLPattern({ pathname: AGENT_PREFIX + path }),
      async handle(request, server) {
        const sessionID = agentSession(request);
        if (!sessionID) return Response.json({ message: "Invalid connections token" }, { status: 401 });
        const body = await request.json().catch(() => undefined) as Body | undefined;
        if (typeof body?.cwd !== "string") return Response.json({ message: "Expected { cwd, … }" }, { status: 400 });
        // A driver or the person's answer may take minutes.
        server.timeout(request, 0);
        return Response.json(await handle(body, sessionID, request));
      },
    };
  }

  function find(body: Body) {
    const loaded = loadConnections(body.cwd, stateDirectory);
    if (loaded.errors.length) throw new Error(`Connections configuration is invalid: ${loaded.errors.join("; ")}`);
    const connection = loaded.connections.find((entry) => entry.id === body.connection);
    if (connection) return connection;
    const known = loaded.connections.map((entry) => entry.id).join(", ") || "none";
    throw new Error(`No connection ${JSON.stringify(body.connection)} (configured: ${known}).`);
  }

  async function push(body: Body, sessionID: string, request: Request): Promise<PushOutcome> {
    if (typeof body.action !== "string" || !body.action.trim() || (body.dry_run !== undefined && typeof body.dry_run !== "boolean")) {
      return { type: "denied", reason: "Expected a nonempty action and an optional boolean dry_run." };
    }
    const input = { action: body.action, payload: body.payload, dryRun: body.dry_run === true };
    // Without a run there is nobody to ask: a push that needs approval is declined.
    const approval = approvals(sessionID);
    const signal = AbortSignal.any([request.signal, shutdown.signal, ...(approval ? [approval.signal] : [])]);
    return gatedPush(find(body), input, {
      cwd: body.cwd, env: process.env, stateDirectory, catalog, sessionID, signal,
      confirm: async (prompt) => approval ? approval.ask({ ...prompt, timeout: CONFIRM_TIMEOUT_MS }, signal) : false,
    });
  }

  const routes: Route[] = [
    agentRoute("list", (body) => {
      const { connections, errors } = loadConnections(body.cwd, stateDirectory);
      return { connections: connections.map((connection) => summarize(connection, catalog)), errors };
    }),
    agentRoute("run", async (body, _, request) => {
      const op = body.op;
      if (op !== "inspect" && op !== "pull" && op !== "test") return { ok: false, error: "op must be inspect, pull or test" };
      try {
        const args = isObject(body.args) ? body.args : {};
        return await runDriver(find(body), op, args, { cwd: body.cwd, env: process.env, signal: request.signal, stateDirectory, catalog });
      } catch (error) {
        return { ok: false, error: (error as Error).message };
      }
    }),
    agentRoute("push", async (body, sessionID, request): Promise<PushOutcome> => {
      try {
        return await push(body, sessionID, request);
      } catch (error) {
        return { type: "denied", reason: (error as Error).message };
      }
    }),
  ];

  return {
    routes: [...routes, ...createConnectionUiRoutes(stateDirectory, catalog, shutdown.signal, events, options.loginHandler)],
    /** Whether a request is the Pi extension's, which carries a session token instead of the bridge's password. */
    isAgentRequest: (url: URL) => url.pathname.startsWith(AGENT_PREFIX),
    /** The variables a spawned Pi needs to use `sessionID`'s connections. */
    agentEnv: (sessionID: string) => ({ DAISY_BLOOM_CONNECTIONS_TOKEN: token(sessionID) }),
    close: () => shutdown.abort(),
  };
}

function isObject(input: unknown): input is Record<string, unknown> {
  return input !== null && typeof input === "object" && !Array.isArray(input);
}

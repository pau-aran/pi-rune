import { timingSafeEqual } from "node:crypto";
import { hostname, tmpdir } from "node:os";
import { EventBus } from "./events";
import { CatalogStore } from "./catalog/store";
import { createBridgeRuntime, type BridgeRuntimeOptions } from "./runtime";
import { createBridgeSpawnOptions, type BridgeEndpointRef } from "./pi/rune-env";
import { createFormRoutes } from "./routes/form";
import { createLocationReloadRoute } from "./routes/location-reload";
import { createPiControlRoutes } from "./routes/pi-control";
import { createSessionRoutes } from "./routes/session";
import { createSessionSlashRoutes } from "./routes/session-slash-ops";
import type { PtySocketData } from "./local/pty";
import type { components } from "./opencode-api";
import { createWorkspace } from "./routes/workspace";
import { createCatalogRoutes } from "./routes/catalog";
import { declinedRoutes } from "./routes/declined";
import { createBrowser } from "./browser/routes";
import { createConnections } from "./connections/routes";
import { createMcpHost } from "./mcp/host";
import { createMcpRoutes } from "./mcp/routes";
import { credentialFile } from "./mcp/store";
import { startPiDownload } from "./pi/download";

/** Start the HTTP bridge without launching Pi. A password is required in managed service mode. */
export function startBridgeServer(options: {
  hostname: string;
  port: number;
  version: string;
  password?: string;
  stateDirectory?: string;
  spawnOptions?: BridgeRuntimeOptions["spawnOptions"];
}) {
  const events = new EventBus();
  // Pi's session history lists the user's projects before Rune has opened any.
  const workspace = createWorkspace(events, options.stateDirectory, () => runtime.pool.sessions.list());
  const endpoint: BridgeEndpointRef = {};
  const browser = createBrowser(events, options.stateDirectory);
  // `runtime` is created below; a push or catalog write asks only after the server is up.
  const approvals = (sessionID: string) => runtime.approval(sessionID);
  const connections = createConnections(options.stateDirectory, approvals, events);
  const mcp = createMcpRoutes(createMcpHost(events, credentialFile()), events, approvals);
  const spawnOptions = createBridgeSpawnOptions({
    stateDirectory: options.stateDirectory,
    endpoint,
    browserEnv: browser.agentEnv,
    connectionsEnv: connections.agentEnv,
    mcpEnv: mcp.agentEnv,
    custom: options.spawnOptions,
  });
  // The catalog probe launches Pi as sessions do, so `/skill:daisy-bloom` and bridge extension commands are listed.
  const catalog = new CatalogStore({ spawnOptions });
  const runtime = createBridgeRuntime(options.version, workspace.resolveLocation, events, catalog, {
    stateDirectory: options.stateDirectory,
    spawnOptions,
  });
  if (options.stateDirectory) {
    startPiDownload(options.stateDirectory, () => {
      runtime.catalog.invalidate();
      // packages/client/src/solid/data.ts: catalog readers refetch on these events.
      for (const type of ["integration.updated", "provider.updated", "model.updated", "agent.updated", "command.updated", "skill.updated"]) {
        events.publish(type, {});
      }
    });
  }
  const credentials = options.password === undefined
    ? undefined
    : Buffer.from(`opencode:${options.password}`).toString("base64");
  const routes = [
    { method: "GET", pattern: new URLPattern({ pathname: "/api/info" }), handle: serverInfo },
    { method: "GET", pattern: new URLPattern({ pathname: "/api/event" }), handle: eventStream },
    ...workspace.routes,
    ...mcp.routes,
    createLocationReloadRoute(runtime.catalog, runtime.pool, events),
    ...createCatalogRoutes({
      events, catalog: runtime.catalog, pool: runtime.catalogPool, resolveSessionCwd: runtime.resolveSessionCwd,
      integrations: mcp.integrations, retireWorkers: () => runtime.pool.retireWorkers(),
    }),
    ...createSessionRoutes(runtime),
    ...createSessionSlashRoutes(runtime),
    ...createPiControlRoutes(runtime),
    ...createFormRoutes(runtime.extensionUI),
    ...browser.routes,
    ...connections.routes,
    ...declinedRoutes,
  ];

  function serverInfo(_: Request, server: Bun.Server<PtySocketData>) {
    return Response.json({
      version: options.version,
      pid: process.pid,
      hostname: hostname(),
      urls: [server.url.origin],
      paths: { tmp: tmpdir() },
      capabilities: { persistentPty: true },
    } satisfies components["schemas"]["ServerInfo"]);
  }

  function eventStream(request: Request, server: Bun.Server<PtySocketData>) {
    server.timeout(request, 0);
    return events.stream();
  }

  const server = Bun.serve<PtySocketData>({
    hostname: options.hostname,
    port: options.port,
    websocket: workspace.websocket,
    fetch(request, server) {
      const url = new URL(request.url);
      if (workspace.isTicketSocket(request.method, url)) {
        return workspace.handleTicketSocket(request, server);
      }
      // The Pi extensions prove themselves with their own tokens (`browser/routes.ts`, `connections/routes.ts`, `mcp/routes.ts`).
      const agent = browser.isAgentRequest(url) || connections.isAgentRequest(url) || mcp.isAgentRequest(url);
      if (credentials !== undefined && !agent && !authorized(request.headers.get("authorization"), credentials)) {
        const body: components["schemas"]["UnauthorizedErrorEncoded"] = {
          _tag: "UnauthorizedError", message: "Invalid server credentials",
        };
        return Response.json(body, {
          status: 401,
          headers: { "WWW-Authenticate": 'Basic realm="OpenCode"' },
        });
      }
      const route = routes.find(({ method, pattern }) => method === request.method && pattern.test(url));
      if (route) return route.handle(request, server);
      if (url.pathname.startsWith("/api/")) {
        console.error(`UNHANDLED ${request.method} ${url.pathname}`);
        return fallbackResponse(501, "Not implemented");
      }
      return fallbackResponse(404, "Not found");
    },
  });

  endpoint.url = server.url.origin;

  return Object.assign(server, {
    setServiceFile(file: string) {
      endpoint.serviceFile = file;
    },
    async close() {
      browser.close();
      connections.close();
      mcp.close();
      await Promise.all([workspace.close(), server.stop(true), runtime.close()]);
    },
  });
}

// The contract has no 501 schema; keep the error untagged for Rune feature detection.
function fallbackResponse(status: 404 | 501, message: string): Response {
  const body: Pick<components["schemas"]["UnknownErrorEncoded"], "message"> = { message };
  return Response.json(body, { status });
}

function authorized(header: string | null, expected: string): boolean {
  const provided = header?.match(/^Basic +([A-Za-z0-9+/]+=*)$/i)?.[1];
  return provided !== undefined && provided.length === expected.length
    && timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
}

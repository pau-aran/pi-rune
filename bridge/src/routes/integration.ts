import type { CatalogStore } from "../catalog/store";
import { changePiCredential, type PiCredentialChange } from "../catalog/provider/auth";
import type { PiIntegration } from "../catalog/provider/catalog";
import type { EventBus } from "../events";
import { requestDirectory } from "../local/git";
import { piMissingMessage } from "../pi/download";
import type { components, operations } from "../opencode-api";
import type { CatalogRoute } from "./catalog";
import { createPackageRoutes } from "./packages";

/** Serve Rune's provider integrations and delegate credential changes to the Pi CLI. */
export function createIntegrationRoutes(
  catalog: CatalogStore,
  events: EventBus,
  extra: () => PiIntegration[] = () => [],
  retireWorkers?: () => Promise<void>,
): CatalogRoute[] {
  const list = new URLPattern({ pathname: "/api/integration" });
  const detail = new URLPattern({ pathname: "/api/integration/:integrationID" });
  const key = new URLPattern({ pathname: "/api/integration/:integrationID/connect/key" });
  const credential = new URLPattern({ pathname: "/api/credential/:credentialID" });

  async function applyCredentialChange(change: PiCredentialChange): Promise<Response> {
    const result = await changePiCredential(change);
    // Pi can persist a credential even if a subsequent catalog sync or readiness check fails.
    catalog.invalidate();
    // packages/client/src/solid/data.ts: catalog readers refetch on these events. Pi auth is global.
    events.publish("integration.updated", {});
    events.publish("provider.updated", {});
    events.publish("model.updated", {});
    events.publish("agent.updated", {});
    switch (result) {
      case "saved":
      case "removed": return new Response(null, { status: 204 });
      case "unsupported-prompt": return Response.json({
        message: "This provider requires more input than an API key. Run pi auth login <provider> --api-key in a terminal.",
      }, { status: 501 });
      case "extension-only": return Response.json({
        message: "This provider comes from a Pi extension and cannot be configured via pi auth login. Run /login inside pi or set its environment variable, then reload.",
      }, { status: 501 });
      case "failed": return invalidCredentialRequest("Pi could not complete the credential change. Check pi auth check --json or try pi auth in a terminal.");
    }
  }

  return [
    ...createPackageRoutes(catalog, events, { retireWorkers }),
    { method: "GET", pattern: list, handle: async (request) => {
      const directory = requestDirectory(new URL(request.url));
      const snapshot = await catalog.get(directory).catch(() => undefined);
      if (!snapshot) return catalogUnavailable();
      const body: operations["integration.list"]["responses"][200]["content"]["application/json"] = {
        location: { directory }, data: [...snapshot.integrations, ...extra()],
      };
      return Response.json(body);
    } },
    { method: "GET", pattern: detail, handle: async (request) => {
      const url = new URL(request.url);
      const id = routeId(detail, url, "integrationID");
      const directory = requestDirectory(url);
      const snapshot = await catalog.get(directory).catch(() => undefined);
      if (!snapshot) return catalogUnavailable();
      const integration = snapshot.integrations.find(row => row.id === id);
      if (!integration) return integrationNotFound(id);
      const body: operations["integration.get"]["responses"][200]["content"]["application/json"] = {
        location: { directory }, data: integration,
      };
      return Response.json(body);
    } },
    { method: "POST", pattern: key, handle: async (request) => {
      const url = new URL(request.url);
      const provider = routeId(key, url, "integrationID");
      const apiKey = await parseIntegrationKey(request);
      if (!apiKey) return invalidCredentialRequest("Enter a single-line API key.");
      if (!validProviderArg(provider)) return integrationNotFound(provider);
      const snapshot = await catalog.get(requestDirectory(url)).catch(() => undefined);
      if (!snapshot) return catalogUnavailable();
      const integration = snapshot.integrations.find(row => row.id === provider);
      if (!integration) return integrationNotFound(provider);
      if (!integration.methods.some(method => method.type === "key")) {
        return invalidCredentialRequest("This Pi provider cannot connect with an API key.");
      }
      return applyCredentialChange({ type: "save-key", provider, key: apiKey });
    } },
    { method: "DELETE", pattern: credential, handle: async (request) => {
      const provider = routeId(credential, new URL(request.url), "credentialID");
      if (!validProviderArg(provider)) return invalidCredentialRequest("Unknown Pi credential.");
      const snapshot = await catalog.get().catch(() => undefined);
      if (!snapshot) return catalogUnavailable();
      const integration = snapshot.integrations.find(row => row.id === provider);
      if (!integration?.connections.some(connection => connection.type === "credential")) {
        return invalidCredentialRequest("No stored Pi credential to remove.");
      }
      return applyCredentialChange({ type: "logout", provider });
    } },
    {
      method: "POST",
      pattern: new URLPattern({ pathname: "/api/integration/:integrationID/connect/oauth" }),
      handle: () => Response.json({
        message: "Pi account sign-in needs a terminal. Run pi auth login <provider> (add --no-browser if needed), then reload the provider catalog.",
      }, { status: 501 }),
    },
  ];
}

async function parseIntegrationKey(request: Request): Promise<string | undefined> {
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") return;
  const body: unknown = await request.json().catch(() => undefined);
  if (!body || typeof body !== "object" || !("key" in body) || typeof body.key !== "string") return;
  const key = body.key.trim();
  if (key.length <= 16_384 && !/\p{C}/u.test(body.key)) return key;
}

function validProviderArg(id: string): boolean {
  // Neither Pi CLI flags nor command-shell metacharacters (Windows npm shim fallback).
  return /^[\w][\w./:@-]*$/.test(id);
}

function invalidCredentialRequest(message: string): Response {
  const body: components["schemas"]["InvalidRequestErrorEncoded"] = { _tag: "InvalidRequestError", message };
  return Response.json(body, { status: 400 });
}

function routeId(pattern: URLPattern, url: URL, name: string): string {
  try { return decodeURIComponent(pattern.exec(url)?.pathname.groups[name] ?? ""); }
  catch { return ""; }
}

function integrationNotFound(id: string): Response {
  const body: components["schemas"]["IntegrationNotFoundErrorEncoded"] = {
    _tag: "IntegrationNotFoundError", integrationID: id, message: "Pi provider not found",
  };
  return Response.json(body, { status: 404 });
}

function catalogUnavailable(): Response {
  const body: components["schemas"]["ServiceUnavailableErrorEncoded"] = {
    _tag: "ServiceUnavailableError", message: piMissingMessage() ?? "Pi catalog is unavailable",
  };
  return Response.json(body, { status: 503 });
}

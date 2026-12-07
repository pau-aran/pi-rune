// The catalog servers on OpenCode's API, and the Pi extension's side (`extension.ts`).
//
// - `/api/mcp` and `/api/experimental/mcp/{server}/connect|disconnect`: status and the switch.
// - `/api/integration/mcp-*`: each server's connect methods, OAuth attempts, key and gcloud connects;
//   `DELETE /api/credential/mcp-*` disconnects. `/api/integration` lists them through `integrations()`.
//   `metadata.source: "mcp"` keeps them out of the model provider list, as the app filters it
//   (`features/connect/src/view.rs` `groups`, after `packages/app`).
// - `/daisy-bloom/mcp/*`: the Pi extension, proving its session with a token the bridge derived for that
//   session (as `browser/routes.ts`) instead of the bridge's password. A call to a tool the server
//   does not annotate `readOnlyHint: true` runs only once the person approves it in the session's
//   form dock, as a connections push (`Approval`, `translate/extension-ui.ts`).

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { EventBus } from "../events";
import { requestDirectory } from "../local/git";
import type { components, operations } from "../opencode-api";
import type { Route } from "../routes/workspace";
import type { Approval } from "../translate/extension-ui";
import type { McpHost } from "./host";
import type { McpState, McpTool } from "./machine";
import { startOAuth, type OAuthAttempt } from "./oauth";
import { errorReply, toPiReply } from "./output";
import { PROVIDERS, piToolName, providerByIntegration, type McpProvider, type Target } from "./providers";
import type { McpCredential } from "./store";

type Schemas = components["schemas"];
type Json<O extends keyof operations> = operations[O]["responses"] extends { 200: { content: { "application/json": infer T } } } ? T : never;

const AGENT_PREFIX = "/daisy-bloom/mcp/";
/** How long a write waits for the person's answer before it counts as declined. */
const CONFIRM_TIMEOUT_MS = 10 * 60_000;
const IDS = PROVIDERS.map((provider) => provider.integrationID).join("|");
const CREDENTIAL = new URLPattern({ pathname: `/api/credential/:credentialID(${IDS})` });
const integrationPath = (tail = "") => new URLPattern({ pathname: `/api/integration/:integrationID(${IDS})${tail}` });

export type McpRoutes = ReturnType<typeof createMcpRoutes>;

export function createMcpRoutes(host: McpHost, events: Pick<EventBus, "publish">, approvals: (sessionID: string) => Approval | undefined) {
  const secret = randomBytes(32);
  const token = (sessionID: string) => createHmac("sha256", secret).update(sessionID).digest("hex");
  const attempts = new Map<string, { provider: McpProvider; attempt: OAuthAttempt }>();

  function integration(provider: McpProvider): Schemas["Integration.Info"] {
    const credential = host.credential(provider.name);
    const state = host.state(provider.name);
    const expired = state.type === "failed" && state.auth ? { status: { status: "needs_auth" as const, message: state.error } } : {};
    return {
      id: provider.integrationID,
      name: provider.title,
      metadata: { source: "mcp" },
      methods: provider.methods,
      connections: credential
        ? [{ type: "credential", id: provider.integrationID, label: credential.label, method: credential.method, ...expired }]
        : [],
    };
  }

  function credentialChanged(provider: McpProvider): void {
    // packages/client/src/solid/data.ts: integration readers refetch on these.
    events.publish("integration.updated", {});
    events.publish("credential.updated", { integrationID: provider.integrationID, credentialID: provider.integrationID });
  }

  async function connect(provider: McpProvider, target: Target, credential: Pick<McpCredential, "method" | "key">): Promise<string | undefined> {
    const message = await host.connect(provider.name, { ...credential, url: target.url, label: target.label, enabled: true, ...(target.project ? { project: target.project } : {}) });
    credentialChanged(provider);
    return message;
  }

  const routes: Route[] = [
    { method: "GET", pattern: new URLPattern({ pathname: "/api/mcp" }), async handle(request) {
      const body: Json<"mcp.list"> = {
        location: { directory: requestDirectory(new URL(request.url)) },
        data: (await host.states()).map(({ provider, state }) => ({
          name: provider.name, title: provider.title, integrationID: provider.integrationID, status: status(state),
        })),
      };
      return Response.json(body);
    } },
    ...(["connect", "disconnect"] as const).map((verb): Route => {
      const pattern = new URLPattern({ pathname: `/api/experimental/mcp/:server/${verb}` });
      return { method: "POST", pattern, async handle(request) {
        const name = decode(pattern.exec(request.url)?.pathname.groups.server);
        if (!PROVIDERS.some((provider) => provider.name === name)) {
          return Response.json({ _tag: "McpServerNotFoundError", server: name, message: `MCP server ${name} not found` } satisfies Schemas["McpServerNotFoundErrorEncoded"], { status: 404 });
        }
        await host.toggle(name, verb === "connect");
        return new Response(null, { status: 204 });
      } };
    }),
    { method: "GET", pattern: integrationPath(), handle(request) {
      const { provider, directory } = target(request, integrationPath());
      return Response.json({ location: { directory }, data: integration(provider) } satisfies Json<"integration.get">);
    } },
    { method: "POST", pattern: integrationPath("/connect/key"), async handle(request) {
      const { provider } = target(request, integrationPath("/connect/key"));
      const body = await json(request);
      const key = typeof body.key === "string" ? body.key.trim() : "";
      if (!provider.methods.some((method) => method.type === "key")) return methodNotFound(provider, "key");
      if (!key || key.length > 16_384 || /\p{C}/u.test(key)) return invalid("Paste the whole access token on one line.");
      const answer = provider.target(record(body.answer));
      if (typeof answer === "string") return invalid(answer);
      const failed = await connect(provider, answer, { method: "key", key });
      return failed ? invalid(failed) : new Response(null, { status: 204 });
    } },
    { method: "POST", pattern: integrationPath("/connect/external"), async handle(request) {
      const { provider } = target(request, integrationPath("/connect/external"));
      const body = await json(request);
      const method = provider.methods.find((candidate) => candidate.type === "external" && candidate.id === body.methodID);
      if (!method) return methodNotFound(provider, String(body.methodID ?? ""));
      const answer = provider.target(record(body.answer));
      if (typeof answer === "string") return invalid(answer);
      const failed = await connect(provider, answer, { method: "external" });
      return failed ? invalid(failed) : new Response(null, { status: 204 });
    } },
    { method: "POST", pattern: integrationPath("/connect/oauth"), async handle(request) {
      const { provider, directory } = target(request, integrationPath("/connect/oauth"));
      const body = await json(request);
      const method = provider.methods.find((candidate) => candidate.type === "oauth" && candidate.id === body.methodID);
      if (!method || !provider.oauth) return methodNotFound(provider, String(body.methodID ?? ""));
      const answer = provider.target(record(body.answer));
      if (typeof answer === "string") return invalid(answer);
      for (const [id, open] of attempts) if (open.provider === provider) { open.attempt.cancel(); attempts.delete(id); }
      const attempt = startOAuth(provider.oauth(answer), async (tokens) => {
        const message = await host.connect(provider.name, { method: "oauth", url: answer.url, label: answer.label, enabled: true, tokens });
        credentialChanged(provider);
        if (message) throw new Error(message);
      });
      attempts.set(attempt.id, { provider, attempt });
      const data: Schemas["Integration.AttemptEncoded"] = {
        attemptID: attempt.id,
        url: attempt.url,
        instructions: `Sign in to ${provider.title} in your browser. If the browser can't reach this computer, paste the address it ends on.`,
        mode: "auto",
        paste: true,
        time: { created: attempt.created, expires: attempt.expires },
      };
      return Response.json({ location: { directory }, data } satisfies Json<"integration.oauth.connect">);
    } },
    { method: "GET", pattern: integrationPath("/connect/oauth/:attemptID"), handle(request) {
      const found = attemptOf(request, integrationPath("/connect/oauth/:attemptID"));
      if (found instanceof Response) return found;
      const { attempt, directory } = found;
      return Response.json({ location: { directory }, data: attemptStatus(attempt) } satisfies Json<"integration.oauth.status">);
    } },
    { method: "DELETE", pattern: integrationPath("/connect/oauth/:attemptID"), handle(request) {
      const found = attemptOf(request, integrationPath("/connect/oauth/:attemptID"));
      if (found instanceof Response) return found;
      found.attempt.cancel();
      attempts.delete(found.attempt.id);
      return new Response(null, { status: 204 });
    } },
    { method: "POST", pattern: integrationPath("/connect/oauth/:attemptID/complete"), async handle(request) {
      const found = attemptOf(request, integrationPath("/connect/oauth/:attemptID/complete"));
      if (found instanceof Response) return found;
      const code = (await json(request)).code;
      if (typeof code !== "string" || !code.trim()) return invalid("Paste the address the browser ended on, or the code it showed.");
      const state = await found.attempt.complete(code);
      if (state.type === "complete") return new Response(null, { status: 204 });
      if (state.type === "failed") return invalid(state.message);
      return invalid(state.type === "waiting" ? "That address has no sign-in code." : "This sign-in has ended. Start again.");
    } },
    { method: "DELETE", pattern: CREDENTIAL, handle(request) {
      const id = CREDENTIAL.exec(request.url)?.pathname.groups.credentialID ?? "";
      const provider = providerByIntegration(id)!;
      if (!host.credential(provider.name)) return invalid(`${provider.title} is not connected.`);
      host.forget(provider.name);
      credentialChanged(provider);
      return new Response(null, { status: 204 });
    } },
    // `retry=1` once per run, so a server that is down doesn't hold up every turn.
    agentRoute("GET", "tools", async (request) => Response.json({
      tools: (await host.tools(new URL(request.url).searchParams.has("retry"))).flatMap(({ provider, tools }) => tools.map((tool, index) => ({
        name: piToolName(provider.name, tool.name),
        label: `${provider.title} ${tool.name}`,
        description: tool.description ?? `${provider.title} tool ${tool.name}.`,
        parameters: tool.inputSchema,
        namespace: { name: provider.name, description: provider.summary },
        ...(tool.annotations ? { annotations: tool.annotations } : {}),
        ...(index === 0 ? { promptGuidelines: guidelines(provider) } : {}),
      }))),
    })),
    agentRoute("POST", "call", async (request, server) => {
      // A query may run for minutes (Snowflake allows 15).
      server.timeout(request, 0);
      const body = await json(request);
      const name = typeof body.name === "string" ? body.name : "";
      const provider = PROVIDERS.find((candidate) => name.startsWith(`${candidate.name}_`));
      if (!provider) return Response.json(errorReply(`Unknown tool ${name}.`));
      const input = record(body.input);
      // Bound to the session's run when the call arrived; without one, a write is declined.
      const approval = approvals(request.headers.get("x-daisy-bloom-session")!);
      const approve = async (tool: McpTool) => {
        if (tool.annotations?.readOnlyHint === true) return true;
        const prompt = { title: `Allow ${provider.title} ${tool.name}?`, message: `${provider.title} does not mark ${tool.name} read-only.\n${JSON.stringify(input, null, 2)}`, timeout: CONFIRM_TIMEOUT_MS };
        return approval ? approval.ask(prompt, request.signal) : false;
      };
      try {
        return Response.json(toPiReply(await host.call(provider.name, name, input, request.signal, approve)));
      } catch (error) {
        return Response.json(errorReply(error instanceof Error ? error.message : String(error)));
      }
    }),
  ];

  function agentRoute(method: string, path: string, handle: Route["handle"]): Route {
    return {
      method,
      pattern: new URLPattern({ pathname: AGENT_PREFIX + path }),
      handle(request, server) {
        const sessionID = request.headers.get("x-daisy-bloom-session") ?? "";
        const provided = request.headers.get("authorization")?.match(/^Bearer ([0-9a-f]{64})$/)?.[1];
        if (!sessionID || !provided || !timingSafeEqual(Buffer.from(provided), Buffer.from(token(sessionID)))) {
          return Response.json({ message: "Invalid MCP token" }, { status: 401 });
        }
        return handle(request, server);
      },
    };
  }

  function attemptOf(request: Request, pattern: URLPattern) {
    const { provider, directory } = target(request, pattern);
    const id = decode(pattern.exec(request.url)?.pathname.groups.attemptID);
    const open = attempts.get(id);
    if (!open || open.provider !== provider) {
      return Response.json({ _tag: "IntegrationAttemptNotFoundError", integrationID: provider.integrationID, attemptID: id, message: "Sign-in not found" } satisfies Schemas["IntegrationAttemptNotFoundErrorEncoded"], { status: 404 });
    }
    return { attempt: open.attempt, directory };
  }

  return {
    routes,
    /** The catalog's integrations, for `GET /api/integration`. */
    integrations: () => PROVIDERS.map(integration),
    isAgentRequest: (url: URL) => url.pathname.startsWith(AGENT_PREFIX),
    /** The variables a spawned Pi needs for `sessionID`'s MCP tools. */
    agentEnv: (sessionID: string) => ({ DAISY_BLOOM_MCP_TOKEN: token(sessionID) }),
    close(): void {
      for (const { attempt } of attempts.values()) attempt.cancel();
      attempts.clear();
      host.close();
    },
  };
}

function status(state: McpState): Schemas["Mcp.Server"]["status"] {
  switch (state.type) {
    case "signed-out": return { status: "needs_auth", error: "Not connected" };
    case "disabled": return { status: "disabled" };
    case "idle":
    case "connecting": return { status: "pending" };
    case "connected": return { status: "connected" };
    case "failed": return state.auth ? { status: "needs_auth", error: state.error } : { status: "failed", error: state.error };
  }
}

function attemptStatus(attempt: OAuthAttempt): Schemas["Integration.AttemptStatus"] {
  const time = { created: attempt.created, expires: attempt.expires };
  switch (attempt.state.type) {
    case "waiting":
    case "exchanging": return { status: "pending", time };
    case "complete": return { status: "complete", time };
    case "failed": return { status: "failed", message: attempt.state.message, time };
    case "expired":
    case "cancelled": return { status: "expired", time };
  }
}

function guidelines(provider: McpProvider): string[] {
  return [
    `The ${provider.name}_* tools reach the person's ${provider.title} data. Prefer read-only queries; change data only when the person asks for it.`,
    `Always put a LIMIT on exploratory ${provider.title} queries, and summarise large results for the person instead of pasting them.`,
  ];
}

function target(request: Request, pattern: URLPattern): { provider: McpProvider; directory: string } {
  const url = new URL(request.url);
  return { provider: providerByIntegration(pattern.exec(url)?.pathname.groups.integrationID ?? "")!, directory: requestDirectory(url) };
}

async function json(request: Request): Promise<Record<string, unknown>> {
  return record(await request.json().catch(() => undefined));
}

function record(input: unknown): Record<string, unknown> {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : {};
}

function decode(raw: string | undefined): string {
  try { return decodeURIComponent(raw ?? ""); } catch { return raw ?? ""; }
}

function invalid(message: string): Response {
  return Response.json({ _tag: "InvalidRequestError", message } satisfies Schemas["InvalidRequestErrorEncoded"], { status: 400 });
}

function methodNotFound(provider: McpProvider, methodID: string): Response {
  return Response.json({ _tag: "IntegrationMethodNotFoundError", integrationID: provider.integrationID, methodID, message: `${provider.title} has no method ${methodID}` } satisfies Schemas["IntegrationMethodNotFoundErrorEncoded"], { status: 404 });
}

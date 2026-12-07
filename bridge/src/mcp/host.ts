// The bridge's MCP clients: one per connected catalog server, opened when something needs it, closed
// on disconnect and shutdown. Each server's lifecycle is the machine in `machine.ts`; this file runs
// its effects and keeps the credentials (`store.ts`) and their tokens fresh.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpError, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { EventBus } from "../events";
import { initialMachine, step, type McpEvent, type McpMachine, type McpState, type McpTool } from "./machine";
import { refreshTokens } from "./oauth";
import { PROVIDERS, piToolName, providerByName, type McpProvider } from "./providers";
import { readCredentials, writeCredentials, type McpCredential, type McpTokens } from "./store";

/** How long a status list or a tool sync waits for servers that are connecting. */
const SETTLE_MS = 10_000;
/** Refresh an OAuth token this long before it expires. */
const REFRESH_EARLY_MS = 60_000;
/** gcloud's access tokens last an hour; ask again before then. */
const GCLOUD_TOKEN_MS = 50 * 60_000;

const RECONNECT_HINT = "Reconnect in Settings › Extensions › MCPs.";

/** A failure only a fresh sign-in fixes. */
class AuthError extends Error {}

type Open = { attempt: number; client: Client };

export type McpHost = ReturnType<typeof createMcpHost>;

export function createMcpHost(events: Pick<EventBus, "publish">, file: string) {
  const credentials = readCredentials(file);
  const machines = new Map<string, McpMachine>(PROVIDERS.map((provider) => [provider.name, initialMachine(credentials[provider.name])]));
  const clients = new Map<string, Open>();
  const waiters = new Map<string, Array<() => void>>();
  const refreshing = new Map<string, Promise<McpTokens>>();
  let gcloud: { token: string; at: number } | undefined;

  function machine(name: string): McpMachine {
    const found = machines.get(name);
    if (!found) throw new Error(`Unknown MCP server ${name}`);
    return found;
  }

  function dispatch(name: string, event: McpEvent): void {
    for (const effect of step(machine(name), event)) {
      switch (effect.type) {
        case "open": void open(name, effect.attempt); break;
        case "close": close(name, effect.attempt); break;
        case "save-switch": {
          const credential = credentials[name];
          if (credential) save(name, { ...credential, enabled: effect.enabled });
          break;
        }
        case "changed": {
          events.publish("mcp.status.changed", { server: name });
          if (machine(name).state.type !== "connecting") for (const wake of waiters.get(name)?.splice(0) ?? []) wake();
          break;
        }
      }
    }
  }

  function save(name: string, credential: McpCredential | undefined): void {
    if (credential) credentials[name] = credential;
    else delete credentials[name];
    writeCredentials(file, credentials);
  }

  async function open(name: string, attempt: number): Promise<void> {
    const provider = providerByName(name)!;
    const credential = credentials[name];
    try {
      if (!credential) throw new AuthError("Not signed in.");
      const client = new Client({ name: "daisy-bloom", version: "1" });
      const transport = new StreamableHTTPClientTransport(new URL(credential.url), { fetch: (input, init) => authorizedFetch(name, input, init) });
      clients.set(`${name}#${attempt}`, { attempt, client });
      await client.connect(transport);
      const tools: McpTool[] = [];
      let cursor: string | undefined;
      do {
        const page = await client.listTools(cursor ? { cursor } : undefined);
        tools.push(...page.tools.map((tool) => ({
          name: tool.name,
          ...(tool.description ? { description: tool.description } : {}),
          inputSchema: tool.inputSchema as Record<string, unknown>,
          ...(tool.annotations ? { annotations: tool.annotations as Record<string, unknown> } : {}),
        })));
        cursor = page.nextCursor;
      } while (cursor);
      dispatch(name, { type: "opened", attempt, tools });
    } catch (error) {
      dispatch(name, { type: "open-failed", attempt, ...mcpFailure(provider, credential, error) });
    }
  }

  function close(name: string, attempt: number): void {
    const key = `${name}#${attempt}`;
    const open = clients.get(key);
    clients.delete(key);
    void open?.client.close().catch(() => {});
  }

  // Every request carries a fresh credential; a 401 refreshes it once and retries.
  async function authorizedFetch(name: string, input: string | URL, init?: RequestInit): Promise<Response> {
    const send = async (fresh: boolean) => {
      const headers = new Headers(init?.headers);
      for (const [key, value] of Object.entries(await authHeaders(name, fresh))) headers.set(key, value);
      return fetch(input, { ...init, headers });
    };
    const response = await send(false);
    if (response.status !== 401 || credentials[name]?.method === "key") return response;
    return send(true);
  }

  async function authHeaders(name: string, fresh: boolean): Promise<Record<string, string>> {
    const credential = credentials[name];
    if (!credential) throw new AuthError("Not signed in.");
    if (credential.method === "key" && credential.key) return { authorization: `Bearer ${credential.key}` };
    if (credential.method === "external") {
      return { authorization: `Bearer ${await gcloudToken(fresh)}`, ...(credential.project ? { "x-goog-user-project": credential.project } : {}) };
    }
    const tokens = credential.tokens;
    if (!tokens) throw new AuthError("Not signed in.");
    if (!fresh && (tokens.expires === undefined || tokens.expires - REFRESH_EARLY_MS > Date.now())) return { authorization: `Bearer ${tokens.access}` };
    return { authorization: `Bearer ${(await refresh(name, tokens)).access}` };
  }

  // One refresh at a time per server: providers may issue single-use refresh tokens.
  function refresh(name: string, tokens: McpTokens): Promise<McpTokens> {
    const running = refreshing.get(name);
    if (running) return running;
    const next = refreshTokens(tokens)
      .then((fresh) => {
        // A disconnect while refreshing wins.
        if (credentials[name]) save(name, { ...credentials[name], tokens: fresh });
        return fresh;
      }, (error: unknown) => {
        throw new AuthError(error instanceof Error ? error.message : "The sign-in could not be refreshed.");
      })
      .finally(() => refreshing.delete(name));
    refreshing.set(name, next);
    return next;
  }

  async function gcloudToken(fresh: boolean): Promise<string> {
    if (!fresh && gcloud && Date.now() - gcloud.at < GCLOUD_TOKEN_MS) return gcloud.token;
    const args = ["auth", "application-default", "print-access-token"];
    const command = process.platform === "win32" ? ["cmd.exe", "/d", "/s", "/c", `gcloud ${args.join(" ")}`] : ["gcloud", ...args];
    let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
    try {
      proc = Bun.spawn(command, { env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(30_000) });
    } catch {
      throw new AuthError("gcloud is not installed. Install the Google Cloud CLI and run gcloud auth application-default login.");
    }
    const [token, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    if (code !== 0 || !token.trim()) {
      gcloud = undefined;
      throw new AuthError("gcloud has no application-default credentials. Run gcloud auth application-default login.");
    }
    gcloud = { token: token.trim(), at: Date.now() };
    return gcloud.token;
  }

  /** Wait until `name` is not connecting, or `ms` passes. */
  function settle(name: string, ms = SETTLE_MS): Promise<void> {
    if (machine(name).state.type !== "connecting") return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      const list = waiters.get(name) ?? [];
      list.push(() => { clearTimeout(timer); resolve(); });
      waiters.set(name, list);
    });
  }

  async function need(names: readonly string[], retry: boolean): Promise<void> {
    for (const name of names) dispatch(name, { type: "need", retry });
    await Promise.all(names.map((name) => settle(name)));
  }

  return {
    state: (name: string): McpState => machine(name).state,
    credential: (name: string): McpCredential | undefined => credentials[name],

    /** Every catalog server's state, connecting the ones that are on but not yet open. */
    async states(): Promise<Array<{ provider: McpProvider; state: McpState }>> {
      await need(PROVIDERS.map((provider) => provider.name), false);
      return PROVIDERS.map((provider) => ({ provider, state: machine(provider.name).state }));
    },

    /** Store a credential and connect with it; on failure put back the one before and say why. */
    async connect(name: string, credential: McpCredential): Promise<string | undefined> {
      const previous = credentials[name];
      save(name, credential);
      dispatch(name, { type: "credential-saved", enabled: true });
      await need([name], true);
      const state = machine(name).state;
      if (state.type === "connected") return;
      const message = state.type === "failed" ? state.error : `${providerByName(name)!.title} did not answer in time.`;
      save(name, previous);
      dispatch(name, previous ? { type: "credential-saved", enabled: previous.enabled } : { type: "credential-removed" });
      return message;
    },

    forget(name: string): void {
      save(name, undefined);
      dispatch(name, { type: "credential-removed" });
    },

    async toggle(name: string, enabled: boolean): Promise<void> {
      dispatch(name, { type: enabled ? "enable" : "disable" });
      if (enabled) await need([name], true);
    },

    /** Connected servers' tools, after connecting the ones that are on; `retry` also retries failures. */
    async tools(retry: boolean): Promise<Array<{ provider: McpProvider; tools: McpTool[] }>> {
      await need(PROVIDERS.map((provider) => provider.name), retry);
      return PROVIDERS.flatMap((provider) => {
        const state = machine(provider.name).state;
        return state.type === "connected" ? [{ provider, tools: state.tools }] : [];
      });
    },

    /**
     * Call a tool by its Pi name once `approve` allows that tool; a failure of the connection itself
     * comes back as `Error`.
     */
    async call(name: string, piName: string, input: Record<string, unknown>, signal: AbortSignal, approve: (tool: McpTool) => Promise<boolean>): Promise<CallToolResult> {
      const provider = providerByName(name)!;
      await need([name], true);
      const state = machine(name).state;
      if (state.type === "failed") throw new Error(mcpToolFailure(state));
      if (state.type !== "connected") throw new Error(`${provider.title} is not connected. ${RECONNECT_HINT}`);
      const tool = state.tools.find((candidate) => piToolName(name, candidate.name) === piName);
      if (!tool) throw new Error(`${provider.title} has no tool ${piName} any more.`);
      if (!await approve(tool)) return { content: [{ type: "text", text: `The person did not approve ${provider.title} ${tool.name}; it did not run.` }], isError: true };
      const open = clients.get(`${name}#${state.attempt}`);
      try {
        return await open!.client.callTool({ name: tool.name, arguments: input }, undefined, { signal, timeout: 15 * 60_000 }) as CallToolResult;
      } catch (error) {
        // The server answered with a JSON-RPC error: the connection is fine.
        if (signal.aborted || error instanceof McpError) throw error;
        const lost = mcpFailure(provider, credentials[name], error);
        dispatch(name, { type: "lost", attempt: state.attempt, ...lost });
        throw new Error(mcpToolFailure(lost));
      }
    },

    close(): void {
      for (const provider of PROVIDERS) dispatch(provider.name, { type: "shutdown" });
    },
  };
}

function mcpFailure(provider: McpProvider, credential: McpCredential | undefined, error: unknown): { error: string; auth: boolean } {
  if (error instanceof AuthError) {
    const message = error.message;
    return { error: /[.!?]$/.test(message) ? message : `${message}.`, auth: true };
  }
  if (error instanceof StreamableHTTPError) {
    const auth = error.code === 401 || error.code === 403;
    const reason = mcpTransportReason(error);
    return { error: `${provider.title} ${auth ? "refused the sign-in" : "could not connect"} (${reason}).`, auth };
  }
  if (error instanceof TypeError && credential) {
    const host = credential.project ? "bigquery.googleapis.com" : credential.label;
    return { error: `Couldn't reach ${host}.`, auth: false };
  }
  const reason = error instanceof Error ? error.message : String(error);
  return { error: `${provider.title} could not connect (${reason}).`, auth: false };
}

function mcpTransportReason(error: StreamableHTTPError): string {
  // The SDK exposes the server's HTTP response body only inside its message.
  const body = error.message.replace(/^Streamable HTTP error: (?:(?:Error POSTing to endpoint|Failed to open SSE stream): )?/, "").trim();
  try {
    const data: unknown = JSON.parse(body);
    if (data && typeof data === "object") {
      if ("error_description" in data && typeof data.error_description === "string") return data.error_description;
      if ("message" in data && typeof data.message === "string") return data.message;
      if ("error" in data && typeof data.error === "string") return data.error;
    }
  } catch {
    if (body && !body.startsWith("<")) return body;
  }
  return error.code ? `HTTP ${error.code}` : "no reason given";
}

function mcpToolFailure(failure: { error: string; auth: boolean }): string {
  return failure.auth ? `${failure.error} ${RECONNECT_HINT}` : failure.error;
}

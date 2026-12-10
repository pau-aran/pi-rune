import { isAbsolute } from "node:path";
import { requestDirectory } from "../local/git";
import type { components, paths } from "../opencode-api";
import { isPiBuiltinCommand, runPiBuiltinCommand } from "../pi-commands";
import { newBridgeMessageId, type BridgeRuntime } from "../runtime";
import { contextRaw, contextUsage } from "../translate/session/context";
import { parseModelRef } from "./catalog";
import type { Route } from "./workspace";

type Schemas = components["schemas"];
type Session = NonNullable<Awaited<ReturnType<BridgeRuntime["findSession"]>>>;
type SessionPath = Extract<keyof paths, `/api/session${string}` | "/api/experimental/session/import">;
type Json200<P extends SessionPath, M extends keyof paths[P]> = paths[P][M] extends {
  responses: { 200: { content: { "application/json": infer T } } };
} ? T : never;

/** Bind a route to an existing Pi session using the request's directory scope. */
export function bindSessionRoutes(runtime: BridgeRuntime) {
  return function sessionRoute(
    method: string,
    suffix: string,
    handle: (session: Session, request: Request, url: URL, messageID: string | undefined, server: Parameters<Route["handle"]>[1]) => Response | Promise<Response>,
    prefix = "/api/session",
  ): Route {
    const pattern = new URLPattern({ pathname: `${prefix}/:sessionID${suffix}` });
    return { method, pattern, async handle(request, server) {
      const url = new URL(request.url);
      const params = pattern.exec(url)?.pathname.groups;
      const id = params?.sessionID ?? "";
      try {
        const session = await runtime.findSession(id, url.searchParams.get("location[directory]") ?? undefined);
        if (session) return await handle(session, request, url, params?.messageID, server);
        return Response.json({ _tag: "SessionNotFoundError", sessionID: id, message: "Pi session not found" } satisfies Schemas["SessionNotFoundErrorEncoded"], { status: 404 });
      } catch (error) {
        console.error(`Pi session route failed: ${method} ${suffix || "/"}`, error instanceof Error ? error.name : "unknown error");
        return Response.json({ _tag: "ServiceUnavailableError", message: "Pi session is unavailable" } satisfies Schemas["ServiceUnavailableErrorEncoded"], { status: 503 });
      }
    } };
  };
}

/** Session CRUD, transcript pages and prompt, command, and interrupt endpoints used by Rune. */
export function createSessionRoutes(runtime: BridgeRuntime): Route[] {
  const root = new URLPattern({ pathname: "/api/session" });
  const active = new URLPattern({ pathname: "/api/session/active" });
  const importPath = new URLPattern({ pathname: "/api/experimental/session/import" });
  const sessionRoute = bindSessionRoutes(runtime);

  return [
    { method: "GET", pattern: active, handle: () => Response.json({ data: runtime.activeSessions() } satisfies Json200<"/api/session/active", "get">) },
    { method: "POST", pattern: importPath, async handle(request) {
      const raw: unknown = await request.json().catch(() => undefined);
      if (!isObject(raw) || !isObject(raw.info) || !Array.isArray(raw.messages)) {
        return invalidSessionRequest("Expected an exported session object with info and messages");
      }
      const explicitDir = isObject(raw.location) ? raw.location.directory : undefined;
      const infoDir = isObject(raw.info.location) ? raw.info.location.directory : undefined;
      const directory = explicitDir ?? infoDir ?? requestDirectory(new URL(request.url));
      if (typeof directory !== "string" || !isAbsolute(directory)) {
        return invalidSessionRequest("Session directory must be absolute");
      }
      const data = await runtime.importSession(directory, raw.info, raw.messages);
      return Response.json({ data } satisfies Json200<"/api/experimental/session/import", "post">);
    } },
    { method: "GET", pattern: root, async handle(request) {
      const query = new URL(request.url).searchParams;
      const directory = query.get("location[directory]") ?? query.get("directory") ?? undefined;
      const parentID = query.get("parentID");
      const projectID = query.get("projectID") ?? query.get("project");
      const sessions = (await runtime.listSessions(directory)).filter(({ info }) => {
        const matchesParent = parentID === null
          ? true
          : parentID === "null"
            ? info.parentID === undefined
            : info.parentID === parentID;
        return matchesParent && (projectID === null || projectID === info.projectID);
      });
      sessions.sort(({ info: a }, { info: b }) => a.time.updated - b.time.updated || a.id.localeCompare(b.id));
      const page = sessionPage(sessions, query, 100, session => session.info.id);
      if (!page) return invalidSessionCursor();
      // Only open transcript files for the sessions in this page.
      const data = await Promise.all(page.data.map(runtime.sessionDetails));
      return Response.json({ data, cursor: page.cursor } satisfies Json200<"/api/session", "get">);
    } },
    { method: "POST", pattern: root, async handle(request) {
      const raw: unknown = await request.json().catch(() => undefined);
      if (!isObject(raw)) return invalidSessionRequest("Expected a session location");
      // Rune's IDs (opencode-kit client/ids.rs) are `ses_` and base62; `ses_cli_` stays reserved for Pi CLI sessions.
      if (raw.id != null && (typeof raw.id !== "string" || !/^ses_[A-Za-z0-9]+$/.test(raw.id))) return invalidSessionRequest("Invalid session ID");
      let parentID: string | undefined;
      let parentDirectory: string | undefined;
      if (raw.parentID != null) {
        if (typeof raw.parentID !== "string" || !/^ses_[A-Za-z0-9_-]+$/.test(raw.parentID)) {
          return invalidSessionRequest("Invalid parent session ID");
        }
        if (raw.id === raw.parentID) return invalidSessionRequest("Session cannot be its own parent");
        const parent = await runtime.findSession(raw.parentID);
        if (!parent) {
          return Response.json(
            { _tag: "SessionNotFoundError", sessionID: raw.parentID, message: "Parent Pi session not found" } satisfies Schemas["SessionNotFoundErrorEncoded"],
            { status: 404 },
          );
        }
        parentID = parent.info.id;
        parentDirectory = parent.info.location.directory;
      }
      const explicitDir = isObject(raw.location) ? raw.location.directory : undefined;
      const directory = explicitDir ?? parentDirectory ?? requestDirectory(new URL(request.url));
      if (typeof directory !== "string" || !isAbsolute(directory)) return invalidSessionRequest("Session directory must be absolute");
      // Pi has one agent, `pi`, so `agent` needs no switch; the model is applied before the first prompt.
      const model = raw.model == null ? undefined : parseModelRef(raw.model);
      if (model && "error" in model) return invalidSessionRequest(model.error);
      const title = typeof raw.title === "string" ? raw.title.trim() || undefined : undefined;
      return Response.json({ data: await runtime.createSession(directory, title, raw.id ?? undefined, model, parentID) } satisfies Json200<"/api/session", "post">);
    } },
    sessionRoute("GET", "", async session => Response.json({ data: await runtime.sessionDetails(session) } satisfies Json200<"/api/session/{sessionID}", "get">)),
    sessionRoute("GET", "/message", async (session, _, url) => {
      const page = sessionPage(await runtime.sessionMessages(session), url.searchParams, 50, message => message.id);
      return page ? Response.json(page satisfies Json200<"/api/session/{sessionID}/message", "get">) : invalidSessionCursor();
    }),
    sessionRoute("GET", "/message/:messageID", async (session, _, _url, messageID) => {
      const data = (await runtime.sessionMessages(session)).find(message => message.id === messageID);
      if (data) return Response.json({ data } satisfies Json200<"/api/session/{sessionID}/message/{messageID}", "get">);
      return Response.json({ _tag: "MessageNotFoundError", sessionID: session.info.id, messageID: messageID ?? "", message: "Pi message not found" } satisfies Schemas["MessageNotFoundErrorEncoded"], { status: 404 });
    }),
    // Rune's context plugin (plugins/context/analyze.js); anomalyco/opencode#68429, not yet in the contract.
    sessionRoute("GET", "/context/usage", async (session, _, url) => Response.json({
      data: contextUsage(await runtime.sessionContext(session), url.searchParams.get("includeText") === "true"),
    }), "/api/experimental/session"),
    sessionRoute("GET", "/context/raw", async (session, _, url) => Response.json({
      data: contextRaw(await runtime.sessionContext(session), url.searchParams.get("includePrompt") === "true"),
    }), "/api/experimental/session"),
    // These are view reads even when Pi has no corresponding feature; see contract/endpoints.md.
    sessionRoute("GET", "/inbox", session => Response.json({ data: runtime.pendingInbox(session.info.id) } satisfies Json200<"/api/session/{sessionID}/inbox", "get">)),
    sessionRoute("GET", "/form", session => Response.json({ data: runtime.extensionUI.pendingForms(session.info.id) } satisfies Json200<"/api/session/{sessionID}/form", "get">)),
    sessionRoute("GET", "/permission", () => Response.json({ data: [] } satisfies Json200<"/api/session/{sessionID}/permission", "get">)),
    sessionRoute("PATCH", "", async (session, request, _url, _messageID, server) => {
      const body: unknown = await request.json().catch(() => undefined);
      if (!isObject(body) || typeof body.title !== "string" || (body.title !== "" && !body.title.trim())) {
        return invalidSessionRequest("Expected a session title or an empty string to regenerate it");
      }
      if (body.title === "") server.timeout(request, 0);
      const title = body.title === "" ? await runtime.regenerateSessionTitle(session, request.signal) : body.title.trim();
      const renamed = await runtime.renameSession(session, title);
      return renamed ? new Response(null, { status: 204 }) : sessionBusy();
    }),
    sessionRoute("POST", "/view", async (session, request) => {
      const body: unknown = await request.json().catch(() => undefined);
      if (!isObject(body) || typeof body.idle !== "number" || !Number.isFinite(body.idle)) {
        return invalidSessionRequest("Expected a numeric idle timestamp");
      }
      runtime.markSessionViewed(session, body.idle);
      return new Response(null, { status: 204 });
    }),
    sessionRoute("DELETE", "", async session => {
      if (runtime.sessionIsActive(session.info.id)) return sessionBusy();
      await runtime.deleteSession(session);
      return new Response(null, { status: 204 });
    }),
    sessionRoute("POST", "/prompt", async (session, request) => {
      const raw: unknown = await request.json().catch(() => undefined);
      if (!isObject(raw) || typeof raw.text !== "string") return invalidSessionRequest("Prompt text must not be empty");
      const files = promptAttachments(raw);
      if (files instanceof Response) return files;
      if (!raw.text.trim() && !files?.length) return invalidSessionRequest("Prompt text must not be empty");
      if (raw.resume === false || raw.delivery === "queue") return unsupportedSessionRequest("Queued prompts are not supported");
      if (raw.id != null && (typeof raw.id !== "string" || !/^msg_[A-Za-z0-9_-]+$/.test(raw.id))) return invalidSessionRequest("Invalid prompt message ID");
      const time = { created: Date.now() };
      const id = typeof raw.id === "string" ? raw.id : newBridgeMessageId(time.created);
      const metadata = isObject(raw.metadata) ? raw.metadata : undefined;
      const item: Schemas["Session.Inbox.User"] = { id, sessionID: session.info.id, time, type: "user", payload: { text: raw.text, files, metadata }, delivery: "steer" };
      // packages/core/src/session/session.ts: a prompt commits a staged revert before it is admitted.
      if (!runtime.sessionIsActive(session.info.id)) await runtime.commitRevert(session);
      // A prompt to a working session steers it (packages/core/src/session/prompt.ts: sending defaults to steer).
      const result = runtime.submitPrompt(session, item);
      if (result.type === "busy") return sessionBusy();
      return Response.json({ data: result.item } satisfies Json200<"/api/session/{sessionID}/prompt", "post">);
    }),
    sessionRoute("POST", "/command", async (session, request) => {
      const raw: unknown = await request.json().catch(() => undefined);
      if (!isObject(raw) || typeof raw.name !== "string" || typeof raw.text !== "string") {
        return invalidSessionRequest("Expected a command name and arguments");
      }
      const files = promptAttachments(raw);
      if (files instanceof Response) return files;

      const { commands, commandSources } = await runtime.catalog.get(session.info.location.directory);
      let { name, text: args } = raw;
      if (name === "skill" && !commands.some(command => command.name === "skill")) {
        const [, skill, rest] = /^\s*(\S+)([\s\S]*)$/.exec(args) ?? [];
        if (!skill) return invalidSessionRequest("Usage: /skill <name> [arguments]");
        name = `skill:${skill}`;
        args = rest?.trimStart() ?? "";
      }
      if (!commands.some(command => command.name === name) && isPiBuiltinCommand(name)) {
        void runPiBuiltinCommand(runtime, session, name, args);
        return new Response(null, { status: 204 });
      }
      if (!commands.some(command => command.name === name)) {
        return Response.json({ _tag: "CommandNotFoundError", command: name, message: `Pi command not found: /${name}` } satisfies Schemas["CommandNotFoundErrorEncoded"], { status: 404 });
      }

      // packages/app/src/composer/submit.ts applies the selection separately. Pi's prompt RPC
      // dispatches extension commands and expands native skill commands and templates. Daisy Bloom
      // sends `delivery: "queue"` to a working session when its follow-up mode is Queue.
      const time = { created: Date.now() };
      const text = args ? `/${name} ${args}` : `/${name}`;
      const delivery = raw.delivery === "queue" ? "queue" : "steer";
      if (!runtime.sessionIsActive(session.info.id)) await runtime.commitRevert(session);
      const result = runtime.submitCommand(session, {
        id: newBridgeMessageId(time.created), sessionID: session.info.id, time, type: "user", payload: { text, files }, delivery,
      }, commandSources[name]);
      return result.type === "busy" ? sessionBusy() : new Response(null, { status: 204 });
    }),
    sessionRoute("POST", "/interrupt", async session => Response.json({ interrupted: await runtime.interruptSession(session.info.id) } satisfies Json200<"/api/session/{sessionID}/interrupt", "post">)),
    sessionRoute("POST", "/fork", async (session, request) => {
      const raw: unknown = await request.json().catch(() => undefined);
      const before = isObject(raw) && typeof raw.before === "string" ? raw.before : undefined;
      const data = await runtime.forkSession(session, before);
      if (data) return Response.json({ data } satisfies Json200<"/api/session/{sessionID}/fork", "post">);
      return Response.json({ _tag: "MessageNotFoundError", sessionID: session.info.id, messageID: before ?? "", message: "Pi message not found" } satisfies Schemas["MessageNotFoundErrorEncoded"], { status: 404 });
    }),
    sessionRoute("POST", "/revert/stage", async (session, request) => {
      const raw: unknown = await request.json().catch(() => undefined);
      if (!isObject(raw) || typeof raw.messageID !== "string") return invalidSessionRequest("Expected a messageID");
      if (runtime.sessionIsActive(session.info.id)) return sessionBusy();
      const data = await runtime.stageRevert(session, raw.messageID);
      if (data) return Response.json({ data } satisfies Json200<"/api/session/{sessionID}/revert/stage", "post">);
      return Response.json({ _tag: "MessageNotFoundError", sessionID: session.info.id, messageID: raw.messageID, message: "Pi message not found" } satisfies Schemas["MessageNotFoundErrorEncoded"], { status: 404 });
    }),
    sessionRoute("DELETE", "/revert", session => {
      if (runtime.sessionIsActive(session.info.id)) return sessionBusy();
      runtime.clearRevert(session);
      return new Response(null, { status: 204 });
    }),
    sessionRoute("POST", "/revert/commit", async session => {
      if (runtime.sessionIsActive(session.info.id)) return sessionBusy();
      await runtime.commitRevert(session);
      return new Response(null, { status: 204 });
    }),
    sessionRoute("POST", "/wait", async (session, request) => {
      await runtime.waitIdle(session.info.id, request.signal);
      return new Response(null, { status: 204 });
    }, "/api/experimental/session"),
  ];
}

// packages/server/src/handlers/message.ts: Rune follows a cursor without resending the order.
function sessionPage<T>(items: T[], query: URLSearchParams, defaultLimit: number, itemID: (item: T) => string) {
  const raw = query.get("cursor");
  const cursor = raw === null ? undefined : parseSessionCursor(raw);
  if (raw !== null && (!cursor || query.has("order"))) return;
  const order = cursor?.order ?? query.get("order") ?? "desc";
  if (order !== "asc" && order !== "desc") return;
  if (order === "desc") items.reverse();
  const requested = Number(query.get("limit"));
  const limit = Number.isSafeInteger(requested) && requested > 0 ? Math.min(requested, 200) : defaultLimit;
  const at = cursor ? items.findIndex(item => itemID(item) === cursor.id) : -1;
  if (cursor && at < 0) return { data: [], cursor: { previous: null, next: null } };
  const end = cursor?.direction === "previous" ? at : at + 1 + limit;
  const start = cursor?.direction === "previous" ? Math.max(0, at - limit) : at + 1;
  const data = items.slice(start, end);
  const encode = (item: T | undefined, direction: "previous" | "next") =>
    item ? Buffer.from(JSON.stringify({ id: itemID(item), order, direction })).toString("base64url") : null;
  return { data, cursor: { previous: encode(data[0], "previous"), next: encode(data.at(-1), "next") } };
}

function parseSessionCursor(encoded: string) {
  try {
    const cursor: unknown = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    if (!isObject(cursor)) return;
    const { id, order, direction } = cursor;
    if (typeof id === "string" && (order === "asc" || order === "desc") && (direction === "next" || direction === "previous")) {
      return { id, order, direction };
    }
  } catch { /* Malformed opaque cursor. */ }
}

function invalidSessionCursor(): Response {
  return Response.json({ _tag: "InvalidCursorError", message: "Invalid Pi session cursor or order" } satisfies Schemas["InvalidCursorErrorEncoded"], { status: 400 });
}

function promptAttachments(raw: Record<string, unknown>) {
  if ([raw.agents, raw.skills].some(value => Array.isArray(value) && value.length)) return unsupportedSessionRequest("Only text and image prompts are supported");
  const attached: unknown[] = Array.isArray(raw.files) ? raw.files : [];
  const files = attached.flatMap(file => imageAttachment(file) ?? []);
  if (files.length !== attached.length) return unsupportedSessionRequest("Only image attachments are supported");
  return files.length ? files : undefined;
}

// packages/core/src/session/prompt.ts: an inline `data:` URL is stored as base64 `data` with an `inline` source.
// Pi takes only images (`ImageContent`), so other files and `file:`/`media:` refs are refused.
function imageAttachment(input: unknown): Schemas["Prompt.FileAttachment"] | undefined {
  if (!isObject(input) || typeof input.uri !== "string") return;
  const [, mime, data] = /^data:(image\/[\w.+-]+)(?:;[^,]*)?;base64,(.+)$/s.exec(input.uri) ?? [];
  if (!mime || !data) return;
  const name = typeof input.name === "string" ? input.name : undefined;
  return { data, mime, source: { type: "inline" }, name };
}

/** Narrow parsed JSON to a record without accepting arrays or null. */
export function isObject(input: unknown): input is Record<string, unknown> {
  return input !== null && typeof input === "object" && !Array.isArray(input);
}

/** Respond with the session API's invalid request envelope. */
export function invalidSessionRequest(message: string): Response {
  return Response.json({ _tag: "InvalidRequestError", message } satisfies Schemas["InvalidRequestErrorEncoded"], { status: 400 });
}

function unsupportedSessionRequest(message: string): Response {
  return Response.json({ message } satisfies Pick<Schemas["UnknownErrorEncoded"], "message">, { status: 501 });
}

/** Respond when the session is already running exclusive work. */
export function sessionBusy(): Response {
  return Response.json({ _tag: "ConflictError", message: "Pi session is running" } satisfies Schemas["ConflictErrorEncoded"], { status: 409 });
}

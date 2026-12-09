import type { components } from "../opencode-api";
import { newBridgeMessageId, type BridgeRuntime } from "../runtime";
import {
  DEFAULT_SETTLED_STATUSES, parseSessionStatusFilter, type SessionRunOutcome, type SessionStatusName,
} from "../session-status";
import type { Route } from "./workspace";

type Schemas = components["schemas"];
type Session = NonNullable<Awaited<ReturnType<BridgeRuntime["findSession"]>>>;
type Message = Schemas["Session.Message.Info"];

/** Bridge-owned session summary including live lifecycle state and location. */
export type PiSessionView = {
  readonly id: string;
  readonly parentID: string | null;
  readonly projectID: string;
  readonly directory: string;
  readonly title: string | null;
  readonly status: SessionStatusName;
  readonly unseen: boolean;
  readonly pendingForms: number;
  readonly outcome?: SessionRunOutcome;
  readonly time: Schemas["Session.Info"]["time"];
  readonly children?: readonly string[];
};

/** Compact transcript entry returned by `/api/pi/sessions/:sessionID/read`. */
export type PiReadableMessage = {
  readonly id: string;
  readonly type: "user" | "assistant" | "shell";
  readonly text: string;
  readonly finish?: string;
  readonly error?: string;
};

/** Bridge-only control routes under `/api/pi/sessions` for live status, wait, read, prompt, stop, and tab open. */
export function createPiControlRoutes(runtime: BridgeRuntime): Route[] {
  const root = new URLPattern({ pathname: "/api/pi/sessions" });

  function sessionRoute(
    method: string,
    suffix: string,
    handle: (session: Session, request: Request, url: URL) => Response | Promise<Response>,
  ): Route {
    const pattern = new URLPattern({ pathname: `/api/pi/sessions/:sessionID${suffix}` });
    return {
      method,
      pattern,
      async handle(request) {
        const url = new URL(request.url);
        const sessionID = pattern.exec(url)?.pathname.groups.sessionID ?? "";
        const session = await runtime.findSession(sessionID, url.searchParams.get("directory") ?? undefined);
        if (!session) {
          return Response.json(
            { ok: false, error: "session_not_found", sessionID, message: `Pi session not found: ${sessionID}` },
            { status: 404 },
          );
        }
        return handle(session, request, url);
      },
    };
  }

  return [
    {
      method: "GET",
      pattern: root,
      async handle(request) {
        const query = new URL(request.url).searchParams;
        const directory = query.get("directory") ?? undefined;
        const parentFilter = query.get("parentID");
        const statusParam = query.get("status");
        const statusFilter = statusParam === null ? undefined : parseSessionStatusFilter([statusParam]);
        if (statusParam !== null && !statusFilter) {
          return invalidControlRequest(`Invalid status filter: ${statusParam}`);
        }
        const all = await runtime.listSessions(directory);
        const childMap = new Map<string, string[]>();
        for (const s of all) {
          if (!s.info.parentID) continue;
          const list = childMap.get(s.info.parentID) ?? [];
          list.push(s.info.id);
          childMap.set(s.info.parentID, list);
        }
        const filtered = all.filter(({ info }) => {
          if (parentFilter === null) return true;
          if (parentFilter === "null") return info.parentID === undefined;
          return info.parentID === parentFilter;
        });
        const views = await Promise.all(filtered.map(s => buildSessionView(runtime, s, childMap.get(s.info.id) ?? [])));
        const sessions = (statusFilter ? views.filter(v => statusFilter.has(v.status)) : views)
          .sort((a, b) => b.time.updated - a.time.updated || a.id.localeCompare(b.id));
        return Response.json({ ok: true, sessions });
      },
    },
    sessionRoute("GET", "", async (session) => {
      const all = await runtime.listSessions();
      const children = all.filter(s => s.info.parentID === session.info.id).map(s => s.info.id);
      const view = await buildSessionView(runtime, session, children);
      const forms = runtime.extensionUI.pendingForms(session.info.id);
      return Response.json({ ok: true, session: view, ...(forms.length ? { forms } : {}) });
    }),
    sessionRoute("POST", "/prompt", async (session, request) => {
      const raw: unknown = await request.json().catch(() => undefined);
      if (!isRecord(raw) || typeof raw.text !== "string" || !raw.text.trim()) {
        return invalidControlRequest("Prompt text must not be empty");
      }
      const wait = raw.wait === true;
      const timeoutMs = parseTimeoutMs(raw.timeoutMs);
      if (raw.timeoutMs !== undefined && timeoutMs === undefined) {
        return invalidControlRequest("timeoutMs must be a positive integer");
      }
      const until = parseUntilOption(raw.until);
      if (raw.until !== undefined && !until) {
        return invalidControlRequest("until must contain valid states (idle, working, blocked, done)");
      }
      const current = await runtime.sessionStatus(session);
      if (current.status === "blocked") {
        return Response.json(
          { ok: false, error: "session_blocked", sessionID: session.info.id, message: "Session is blocked on a pending form", ...current },
          { status: 409 },
        );
      }
      const time = { created: Date.now() };
      const item: Schemas["Session.Inbox.User"] = {
        id: newBridgeMessageId(time.created),
        sessionID: session.info.id,
        time,
        type: "user",
        payload: { text: raw.text },
        delivery: "steer",
      };
      // A working session is steered: Pi delivers the text before its next model call.
      const submitted = runtime.submitPrompt(session, item);
      if (submitted.type === "busy") {
        return Response.json({ ok: false, error: "session_busy", sessionID: session.info.id, message: "Pi session is running" }, { status: 409 });
      }
      if (!wait) {
        const snapshot = await runtime.sessionStatus(session);
        return Response.json({ ok: true, sessionID: session.info.id, messageID: submitted.item.id, ...snapshot });
      }
      const waited = await runtime.waitForSessionStatus(session, {
        until: until ?? DEFAULT_SETTLED_STATUSES,
        timeoutMs,
        signal: request.signal,
      });
      if (waited.type === "timeout") {
        return Response.json(
          { ok: false, error: "timeout", sessionID: session.info.id, message: "Timed out waiting for session to settle", ...waited.snapshot },
          { status: 408 },
        );
      }
      const refreshed = (await runtime.findSession(session.info.id, session.info.location.directory)) ?? session;
      const messages = await runtime.sessionMessages(refreshed);
      const lastReply = extractLastAssistantReply(messages);
      return Response.json({
        ok: true,
        sessionID: session.info.id,
        messageID: submitted.item.id,
        ...waited.snapshot,
        lastReply,
      });
    }),
    sessionRoute("POST", "/wait", async (session, request) => {
      const raw: unknown = await request.json().catch(() => ({}));
      const body = isRecord(raw) ? raw : {};
      const timeoutMs = parseTimeoutMs(body.timeoutMs);
      if (body.timeoutMs !== undefined && timeoutMs === undefined) {
        return invalidControlRequest("timeoutMs must be a positive integer");
      }
      const until = parseUntilOption(body.until);
      if (body.until !== undefined && !until) {
        return invalidControlRequest("until must contain valid states (idle, working, blocked, done)");
      }
      const waited = await runtime.waitForSessionStatus(session, {
        until: until ?? DEFAULT_SETTLED_STATUSES,
        timeoutMs,
        signal: request.signal,
      });
      if (waited.type === "timeout") {
        return Response.json(
          { ok: false, error: "timeout", sessionID: session.info.id, message: "Timed out waiting for session status", ...waited.snapshot },
          { status: 408 },
        );
      }
      return Response.json({ ok: true, sessionID: session.info.id, ...waited.snapshot });
    }),
    sessionRoute("GET", "/read", async (session, _, url) => {
      const linesParam = url.searchParams.get("lines");
      let lineLimit: number | undefined;
      if (linesParam !== null) {
        const parsed = Number(linesParam);
        if (!Number.isSafeInteger(parsed) || parsed < 1) return invalidControlRequest("lines must be a positive integer");
        lineLimit = parsed;
      }
      const all = url.searchParams.get("all") === "true";
      const [snapshot, rawMessages] = await Promise.all([
        runtime.sessionStatus(session),
        runtime.sessionMessages(session),
      ]);
      const readable = rawMessages.flatMap(toReadableMessage);
      const messages = all ? readable : readable.slice(-20);
      const lastReply = extractLastAssistantReply(rawMessages);
      const allLines = lastReply ? lastReply.split(/\r?\n/) : [];
      const lines = lineLimit !== undefined ? allLines.slice(-lineLimit) : allLines;
      return Response.json({
        ok: true,
        sessionID: session.info.id,
        ...snapshot,
        lastReply: lineLimit !== undefined ? lines.join("\n") : lastReply,
        lines,
        messages,
      });
    }),
    sessionRoute("POST", "/open", async (session, request) => {
      const raw: unknown = await request.json().catch(() => ({}));
      const focus = isRecord(raw) && raw.focus === true;
      runtime.openSessionTab(session, focus);
      return Response.json({ ok: true, sessionID: session.info.id, focus });
    }),
    sessionRoute("POST", "/stop", async (session) => {
      const stopped = await runtime.interruptSession(session.info.id);
      const snapshot = await runtime.sessionStatus(session);
      return Response.json({ ok: true, sessionID: session.info.id, stopped, ...snapshot });
    }),
  ];
}

async function buildSessionView(runtime: BridgeRuntime, session: Session, children: readonly string[]): Promise<PiSessionView> {
  const [details, snapshot] = await Promise.all([
    runtime.sessionDetails(session),
    runtime.sessionStatus(session),
  ]);
  return {
    id: details.id,
    parentID: details.parentID ?? null,
    projectID: details.projectID,
    directory: details.location.directory,
    title: details.title ?? null,
    status: snapshot.status,
    unseen: snapshot.unseen,
    pendingForms: snapshot.pendingForms,
    ...(snapshot.outcome ? { outcome: snapshot.outcome } : {}),
    time: details.time,
    children,
  };
}

function toReadableMessage(message: Message): PiReadableMessage[] {
  if (message.type === "user") {
    return [{ id: message.id, type: "user", text: message.text }];
  }
  if (message.type === "assistant") {
    const text = message.content
      .flatMap(part => part.type === "text" ? [part.text] : [])
      .join("\n")
      .trim();
    return [{
      id: message.id,
      type: "assistant",
      text,
      ...(message.finish ? { finish: message.finish } : {}),
      ...(message.error ? { error: message.error.message } : {}),
    }];
  }
  if (message.type === "shell") {
    return [{ id: message.id, type: "shell", text: `$ ${message.command}\n${message.output?.output ?? ""}` }];
  }
  return [];
}

function extractLastAssistantReply(messages: readonly Message[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.type !== "assistant") continue;
    const text = message.content
      .flatMap(part => part.type === "text" ? [part.text] : [])
      .join("\n")
      .trim();
    if (text) return text;
  }
  return "";
}

function parseTimeoutMs(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) return undefined;
  return value;
}

function parseUntilOption(value: unknown): Set<SessionStatusName> | undefined {
  if (typeof value === "string") return parseSessionStatusFilter([value]);
  if (Array.isArray(value) && value.every((v): v is string => typeof v === "string")) {
    return parseSessionStatusFilter(value);
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function invalidControlRequest(message: string): Response {
  return Response.json({ ok: false, error: "invalid_request", message }, { status: 400 });
}

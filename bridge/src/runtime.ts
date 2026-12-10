import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { appendFile, mkdir, readFile, rename as renameFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  CURRENT_SESSION_VERSION, type CustomEntry, type FileEntry, type RpcResponse, type SessionEntry, type SessionHeader, type SessionInfoEntry, type SessionMessageEntry,
} from "@earendil-works/pi-coding-agent";
import type { PiSlashCommand } from "./catalog/map";
import { CatalogStore } from "./catalog/store";
import { EventBus } from "./events";
import type { components } from "./opencode-api";
import { applyModelSwitch, type ModelSwitch } from "./routes/catalog";
import { PiProcessPool, type PiPoolOptions, type PiRpc, type PiRpcEvent, type PiSessionSummary } from "./pi/index";
import { initialRunInbox, stepRunInbox, type RunInbox, type RunInboxEffect, type RunInboxEvent } from "./run-inbox";
import { createSessionTextGenerator } from "./session/generate";
import { SessionMetadataStore } from "./session/meta";
import { aliasPath, movePiSessionFile } from "./session/move";
import {
  DEFAULT_SETTLED_STATUSES, initialSessionLifecycle, projectSessionStatus, stepSessionLifecycle,
  type SessionLifecycleEvent, type SessionLifecycleState, type SessionRunOutcome, type SessionStatusName, type SessionStatusSnapshot,
} from "./session/status";
import { createExtensionEvents, extensionErrorToast } from "./translate/extension-events";
import { createExtensionUI, type Approval } from "./translate/extension-ui";
import {
  activePiBranch, openCodeEntryId, openCodeMessageId, openCodeSessionId, openCodeSessionInfo, openCodeUsage, piSessionId, piSessionModel, transcriptExecutionTimes,
  streamedMessageKey, toOpenCodeMessages, transcriptUsage,
} from "./translate/session/history";
import { piContext, type PiContext } from "./translate/session/context";
import { buildPiSessionImport } from "./translate/session/import";
import { openStreamingAssistant, stepSessionStream, type SessionStreamInput, type SessionStreamState } from "./translate/session/stream";

type Schemas = components["schemas"];
type SessionInfo = Schemas["Session.Info"];
type InboxUser = Schemas["Session.Inbox.User"];
type Message = Schemas["Session.Message.Info"];
type Revert = Schemas["Session.Revert"];
type PiCommandSource = PiSlashCommand["source"];
type RuntimeSession = { type: "draft"; info: SessionInfo } | { type: "saved"; info: SessionInfo; path: string };
// "starting" includes waiting for a free Pi process; aborting `wait` ends that wait.
type RunPhase = { type: "starting"; wait: AbortController } | { type: "stopping-start" }
  | { type: "running" | "stopping"; rpc: PiRpc; path?: string; release: () => void }
  | { type: "finishing"; path?: string };
type Run = {
  item: InboxUser; session: RuntimeSession; phase: RunPhase; stream: SessionStreamState; inbox: RunInbox;
  // Pi runs RPC commands concurrently: settlement waits for these so `clear_queue` can't overtake a steer.
  steerRequests: Promise<unknown>;
  // Aborted when the run leaves "starting"/"running": ends the person's approvals it asked for.
  ended: AbortController;
  messageIDs: Map<string, string>; user: Extract<Message, { type: "user" }>;
};

/** Optional persistence and Pi spawn customization for the bridge runtime. */
export type BridgeRuntimeOptions = {
  stateDirectory?: string;
  spawnOptions?: PiPoolOptions["spawnOptions"];
};

/** A time-ordered message ID like Rune's client-generated `msg_` IDs. */
export function newBridgeMessageId(now: number): string {
  return openCodeMessageId(now, randomBytes(7).toString("hex"));
}

/** The one event bus, Pi pool and catalog shared by all session and model routes. */
export function createBridgeRuntime(
  version: string,
  resolveLocation: (directory: string, activeAt?: number) => Promise<Schemas["Location.PublicInfo"]>,
  events: EventBus,
  catalog: CatalogStore,
  options: BridgeRuntimeOptions = {},
) {
  const drafts = new Map<string, SessionInfo>();
  const executionTimes = new Map<string, Pick<SessionInfo["time"], "busy" | "idle">>();
  const runs = new Map<string, Run>();
  const sessionOperations = new Set<string>();
  const children = new Map<string, PiRpc>();
  const known = new Map<string, PiSessionSummary>();
  // Models picked when Rune created a draft, applied when the session's Pi is first acquired.
  const createdModels = new Map<string, ModelSwitch>();
  const meta = new SessionMetadataStore(options.stateDirectory);
  const textGenerator = createSessionTextGenerator();
  const lifecycles = new Map<string, SessionLifecycleState>();
  const lifecycleListeners = new Set<(sessionID: string, state: SessionLifecycleState) => void>();
  // Each session's staged revert boundary (a message ID) until it is cleared or committed.
  const reverts = new Map<string, string>();

  function stepLifecycle(sessionID: string, event: SessionLifecycleEvent): SessionLifecycleState {
    const prev = lifecycles.get(sessionID) ?? { type: "idle" };
    const next = stepSessionLifecycle(prev, event);
    if (next === prev && lifecycles.has(sessionID)) return next;
    lifecycles.set(sessionID, next);
    for (const listener of lifecycleListeners) listener(sessionID, next);
    return next;
  }

  const extensionEvents = createExtensionEvents(events);
  const extensionUI = createExtensionUI(events, extensionEvents.forward, (sessionID, delta) => {
    stepLifecycle(sessionID, { type: delta === "opened" ? "form-opened" : "form-closed" });
  });
  const pool = new PiProcessPool({
    spawnOptions: options.spawnOptions,
    onEvent: (id, event, rpc) => onPiEvent(openCodeSessionId(id), event, rpc),
  });

  async function acquire(sessionID: string, directory: string, signal?: AbortSignal) {
    const lease = await pool.checkout(piSessionId(sessionID), directory, signal);
    const child = lease.rpc;
    try {
      const model = createdModels.get(sessionID);
      if (model) {
        createdModels.delete(sessionID);
        await applyModelSwitch(child, model);
        catalog.invalidate(directory);
      }
    } catch (error) {
      lease.release();
      throw error;
    }
    if (children.get(sessionID) !== child) {
      children.set(sessionID, child);
      void child.exited.then(() => {
        if (children.get(sessionID) === child) children.delete(sessionID);
      });
    }
    return lease;
  }

  /**
   * A slash command can change Pi's commands, skills or models (`/reload`, an extension's own);
   * packages/client/src/solid/data.ts refetches its `/` list and pickers on these events.
   */
  function refreshCatalog(directory: string) {
    catalog.invalidate(directory);
    for (const type of ["command.updated", "skill.updated", "model.updated"] as const) events.publish(type, {}, undefined, { directory });
  }

  async function savedSession(summary: PiSessionSummary, parentID?: string): Promise<RuntimeSession> {
    const id = openCodeSessionId(summary.id);
    const location = await resolveLocation(summary.cwd, summary.lastActivityAt);
    const info = openCodeSessionInfo(summary, location.project.id, meta.getParent(id) ?? parentID);
    return { type: "saved", info, path: summary.path };
  }

  async function listSessions(directory?: string): Promise<RuntimeSession[]> {
    const saved = directory === undefined
      ? [...new Map((await Promise.all([pool.sessions.list(), ...meta.movedDirectories().map(cwd => pool.sessions.list(cwd))]))
        .flat().map(summary => [summary.path, summary])).values()].sort((a, b) => b.lastActivityAt - a.lastActivityAt)
      : await pool.sessions.list(directory);
    const idsByPath = new Map(saved.map(s => [s.path, openCodeSessionId(s.id)]));
    const projects = new Map<string, ReturnType<typeof resolveLocation>>();
    const sessions = await Promise.all(saved.map(async (summary) => {
      const id = openCodeSessionId(summary.id);
      known.set(id, summary);
      if (!runs.has(id)) drafts.delete(id);
      // Newest first: a project's first session carries its last Pi activity.
      const project = projects.get(summary.cwd) ?? resolveLocation(summary.cwd, summary.lastActivityAt);
      projects.set(summary.cwd, project);
      const parentID = meta.getParent(id) ?? (summary.parentSession ? idsByPath.get(summary.parentSession) : undefined);
      const info = openCodeSessionInfo(summary, (await project).project.id, parentID);
      return { type: "saved", info, path: summary.path } as const;
    }));
    const savedIds = new Set(sessions.map(session => session.info.id));
    const unsaved = [...drafts.values()]
      .filter(info => !savedIds.has(info.id) && (!directory || info.location.directory === directory))
      .map(info => ({ type: "draft", info }) as const);
    return [...sessions, ...unsaved];
  }

  async function findSession(sessionID: string, directory?: string): Promise<RuntimeSession | undefined> {
    const draft = drafts.get(sessionID);
    if (draft) return { type: "draft", info: draft };
    const summaries = await pool.sessions.list(directory ?? known.get(sessionID)?.cwd ?? meta.movedDirectory(sessionID));
    const summary = summaries.find(s => openCodeSessionId(s.id) === sessionID);
    if (!summary) return;
    known.set(sessionID, summary);
    const parent = summaries.find(s => s.path === summary.parentSession);
    return savedSession(summary, parent && openCodeSessionId(parent.id));
  }

  /** packages/core/src/session.ts: Rune picks the ID and prompts it next; an existing ID is returned unchanged. */
  async function createSession(
    directory: string,
    title?: string,
    requestedID?: string,
    model?: ModelSwitch,
    parentID?: string,
  ): Promise<SessionInfo> {
    const existing = requestedID && await findSession(requestedID, directory);
    if (existing) return existing.info;
    const location = await resolveLocation(directory);
    const id = requestedID || `ses_${randomBytes(16).toString("hex")}`;
    const now = Date.now();
    if (parentID) meta.setParent(id, parentID);
    const info: SessionInfo = {
      id, title, agent: "pi", projectID: location.project.id, location: { directory: location.directory },
      time: { created: now, updated: now },
      ...(parentID ? { parentID } : {}),
      ...(model ? { model } : {}),
      ...openCodeUsage(),
    };
    drafts.set(id, info);
    if (model) createdModels.set(id, model);
    events.publish("session.created", {
      sessionID: id, projectID: info.projectID, location: info.location, slug: id, version, title, subpath: "",
      ...(parentID ? { parentID } : {}),
      ...(model ? { model } : {}),
    }, id, info.location);
    return info;
  }

  /** Materialize an exported OpenCode `{ info, messages }` transcript as a new Pi v3 session file. */
  async function importSession(
    directory: string,
    rawInfo: Record<string, unknown>,
    rawMessages: readonly unknown[],
  ): Promise<SessionInfo> {
    const location = await resolveLocation(directory);
    const id = `ses_${randomBytes(16).toString("hex")}`;
    const imported = buildPiSessionImport(id, location.directory, rawInfo, rawMessages);
    return savePiSession(imported.header, imported.jsonl, imported.aliases);
  }

  /**
   * Forks `session` into a new one holding its active branch before message `before`, or all of it
   * (packages/core/src/session/projector.ts `projectFork`); undefined when `before` is not in it.
   * The fork's header has no `parentSession`: the bridge projects that as `parentID`, a subagent's
   * link, and official forks have no parent.
   */
  async function forkSession(session: RuntimeSession, before?: string): Promise<SessionInfo | undefined> {
    const path = session.type === "saved" ? session.path : undefined;
    let entries = path ? await readPiEntries(path) : [];
    if (before !== undefined) {
      const ids = path ? await readMessageAliases(path) : new Map<string, string>();
      const at = entries.findIndex(entry => openCodeEntryId(entry, e => ids.get(e.id)) === before);
      if (at < 0) return;
      entries = entries.slice(0, at);
    }
    return forkEntries(session, entries);
  }

  /** Forks `session` into a new one holding `entries`, a root-to-leaf path of its Pi tree. */
  async function forkEntries(session: RuntimeSession, entries: readonly SessionEntry[]): Promise<SessionInfo> {
    const timestamp = new Date().toISOString();
    const header: SessionHeader = {
      type: "session", version: CURRENT_SESSION_VERSION, id: `ses_${randomBytes(16).toString("hex")}`, timestamp, cwd: session.info.location.directory,
    };
    const title = forkTitle(session.info.title);
    const named: SessionInfoEntry[] = title
      ? [{ type: "session_info", id: randomBytes(8).toString("hex"), parentId: entries.at(-1)?.id ?? null, timestamp, name: title }]
      : [];
    const jsonl = `${[header, ...entries, ...named].map(entry => JSON.stringify(entry)).join("\n")}\n`;
    return savePiSession(header, jsonl, new Map());
  }

  /** Saves a Pi JSONL session file (Pi's `/import`), keeping its ID and working directory. */
  async function importPiSession(jsonl: string): Promise<SessionInfo> {
    // SAFETY: the header's fields are checked below before it is used as Pi's `SessionHeader`.
    const header = JSON.parse(jsonl.split("\n", 1)[0]!) as Partial<SessionHeader>;
    if (header.type !== "session" || typeof header.id !== "string" || typeof header.cwd !== "string" || typeof header.timestamp !== "string") {
      throw new Error("Not a Pi session file");
    }
    if (await findSession(openCodeSessionId(header.id), header.cwd)) throw new Error(`Pi session ${header.id} already exists`);
    return savePiSession(header as SessionHeader, jsonl.endsWith("\n") ? jsonl : `${jsonl}\n`, new Map());
  }

  /** Writes a new Pi session file and its message-ID aliases, then announces it as `session.created`. */
  async function savePiSession(header: SessionHeader, jsonl: string, aliases: Map<string, string>): Promise<SessionInfo> {
    const { id, cwd } = header;
    const sessionDir = await pool.sessions.sessionDirectory(cwd);
    await mkdir(sessionDir, { recursive: true, mode: 0o700 });
    const fileTimestamp = header.timestamp.replace(/[:.]/g, "-");
    const target = join(sessionDir, `${fileTimestamp}_${id}.jsonl`);
    const temp = `${target}.${process.pid}.tmp`;
    await writeFile(temp, jsonl, { mode: 0o600 });
    await renameFile(temp, target);
    if (aliases.size) {
      const aliasTarget = aliasPath(target);
      const aliasTemp = `${aliasTarget}.${process.pid}.tmp`;
      await writeFile(aliasTemp, JSON.stringify(Object.fromEntries(aliases)), { mode: 0o600 });
      await renameFile(aliasTemp, aliasTarget);
    }
    const saved = await findSession(id, cwd);
    if (!saved) throw new Error(`Saved Pi session not indexed: ${id}`);
    const details = await sessionDetails(saved);
    events.publish("session.created", {
      sessionID: id,
      projectID: details.projectID,
      location: details.location,
      slug: id,
      version,
      title: details.title,
      subpath: "",
    }, id, details.location);
    return details;
  }

  async function sessionTranscript(session: RuntimeSession) {
    const run = runs.get(session.info.id);
    const path = session.type === "saved" ? session.path : run && "path" in run.phase ? run.phase.path : undefined;
    const entries = path ? await readPiEntries(path) : [];
    const ids = path ? await readMessageAliases(path) : new Map<string, string>();
    const alias = (entry: SessionMessageEntry) => ids.get(entry.id) ?? run?.messageIDs.get(streamedMessageKey(entry.message));
    const messages = toOpenCodeMessages(entries, alias);
    if (run && !messages.some(message => message.id === run.item.id)) messages.push(run.user);
    const assistant = run && openStreamingAssistant(run.stream);
    return {
      entries,
      alias,
      messages: assistant ? messages.filter(message => message.id !== assistant.id && message.id !== `${assistant.id}_idle`).concat(assistant) : messages,
    };
  }

  async function sessionMessages(session: RuntimeSession): Promise<Message[]> {
    return (await sessionTranscript(session)).messages;
  }

  /** Pi's model context for the session's active branch, read from its saved transcript. */
  async function sessionContext(session: RuntimeSession): Promise<PiContext> {
    const { entries, alias } = await sessionTranscript(session);
    return piContext(entries, alias, session.info.location.directory);
  }

  async function sessionDetails(session: RuntimeSession): Promise<SessionInfo> {
    const { entries, messages } = await sessionTranscript(session);
    // packages/app/src/composer/submit.ts compares the pick against the saved session model.
    // Pi restores these settings from the active branch, not from its global default.
    const model = piSessionModel(entries) ?? session.info.model;
    // An extension's message after the run's end does not change how the run ended.
    const tail = messages.findLast(message => message.type !== "system");
    const run = runs.get(session.info.id);
    const viewed = meta.getViewedAt(session.info.id);
    const withTimes = withExecutionTimes(session.info, messages);
    const revert = reverts.get(session.info.id);
    return {
      ...withTimes,
      ...(model ? { model } : {}),
      ...(revert ? { revert: { messageID: revert } } : {}),
      time: { ...withTimes.time, ...(viewed !== undefined ? { viewed } : {}) },
      ...transcriptUsage(messages),
      ...(tail?.type === "idle" && !run ? { outcome: tail.outcome } : {}),
    };
  }

  function withExecutionTimes(info: SessionInfo, messages: readonly Message[]): SessionInfo {
    const execution = executionTimes.get(info.id) ?? transcriptExecutionTimes(messages);
    return { ...info, time: { ...info.time, ...execution } };
  }

  function startIdleOperation<T>(sessionID: string, operation: () => Promise<T>): Promise<T> | undefined {
    if (runs.has(sessionID) || sessionOperations.has(sessionID) || children.get(sessionID)?.busy) return;
    sessionOperations.add(sessionID);
    return operation().finally(() => sessionOperations.delete(sessionID));
  }

  // packages/core/src/session/session.ts: compaction is admitted before the model call completes.
  function compactSession(session: RuntimeSession, item: Schemas["Session.Inbox.Compaction"], customInstructions?: string) {
    const { id: sessionID, location } = session.info;
    return startIdleOperation(sessionID, async () => {
      const input = { sessionID, reason: "manual", inputID: item.id } as const;
      events.publish("session.compaction.started", input, sessionID, location);
      try {
        await commitRevert(session);
        const { rpc, release } = await acquire(sessionID, location.directory);
        try {
          const { data } = await rpc.request({ type: "compact", ...(customInstructions ? { customInstructions } : {}) });
          events.publish("session.compaction.ended", {
            sessionID, reason: "manual", text: data.summary, ...openCodeUsage(data.usage),
          }, sessionID, location);
        } finally {
          release();
        }
      } catch (error) {
        events.publish("session.compaction.failed", {
          ...input, error: { type: "compaction", message: error instanceof Error ? error.message : "Pi compaction failed" },
        }, sessionID, location);
      }
    });
  }

  // packages/app/src/composer/submit.ts: shell submission settles after the command does.
  function runSessionShell(session: RuntimeSession, command: string, messageID?: string) {
    const { id: sessionID, location } = session.info;
    return startIdleOperation(sessionID, async () => {
      if (messageID && session.type === "saved" && [...(await readMessageAliases(session.path)).values()].includes(messageID)) return;
      const { rpc, release } = await acquire(sessionID, location.directory);
      try {
        const { sessionFile: path } = await rpc.ready;
        if (!path) throw new Error("Pi shell session has no transcript path");
        if (session.type === "draft" && session.info.title) {
          await rpc.request({ type: "set_session_name", name: session.info.title });
        }
        const started = Date.now();
        const id = messageID ?? newBridgeMessageId(started);
        const shell: Schemas["Shell.Info"] = {
          id, command, status: "running", cwd: location.directory, shell: "pi", file: "", metadata: {}, time: { started },
        };
        events.publish("session.shell.started", { sessionID, shell }, sessionID, location, `evt_${id.slice(4)}`);
        let result: Extract<RpcResponse, { command: "bash"; success: true }>["data"] | undefined;
        try {
          ({ data: result } = await rpc.request({ type: "bash", command }));
          await persistSessionShell(session, rpc, path, id);
        } finally {
          const output = result?.output ?? "";
          const size = Buffer.byteLength(output);
          events.publish("session.shell.ended", {
            sessionID,
            shell: {
              ...shell, status: !result || result.cancelled ? "killed" : "exited", exit: result?.exitCode,
              time: { started, completed: Date.now() },
            },
            output: { output, size, cursor: size, truncated: result?.truncated ?? false },
          }, sessionID, location);
        }
      } finally {
        release();
      }
    });
  }

  async function persistSessionShell(session: RuntimeSession, rpc: PiRpc, path: string, id: string) {
    if (session.type === "draft" && !await stat(path).then(() => true, () => false)) {
      // Pi buffers a shell-only draft in memory. Persist Pi's own entries, then reopen on next use
      // so its session manager knows the file already exists.
      const { data } = await rpc.request({ type: "get_entries" });
      const header: SessionHeader = {
        type: "session", version: CURRENT_SESSION_VERSION, id: piSessionId(session.info.id),
        cwd: session.info.location.directory, timestamp: new Date(session.info.time.created).toISOString(),
      };
      await pool.retireWorkers(undefined, header.id);
      await writeFile(path, `${[header, ...data.entries].map(entry => JSON.stringify(entry)).join("\n")}\n`, { flag: "wx", mode: 0o600 });
    }
    const entry = (await readPiEntries(path)).findLast(item => item.type === "message" && item.message.role === "bashExecution");
    if (entry?.type !== "message") throw new Error("Pi did not record the shell command");
    await saveMessageAliases(path, new Map([[streamedMessageKey(entry.message), id]]));
    drafts.delete(session.info.id);
  }

  // packages/app/src/session/commands/use-session-commands.tsx: the moved event relocates the open session.
  async function moveSession(session: RuntimeSession, directory: string): Promise<"moved" | "busy"> {
    const { id, parentID } = session.info;
    return await startIdleOperation(id, async () => {
      if (!await pool.retireIdleSession(piSessionId(id))) return "busy" as const;
      const destination = await resolveLocation(directory);
      if (destination.directory === session.info.location.directory) return "moved" as const;
      const location = { directory: destination.directory };
      const projectID = destination.project.id;
      if (session.type === "saved") {
        await movePiSessionFile(session.path, await pool.sessions.sessionDirectory(location.directory), location.directory);
        known.delete(id);
        meta.setMovedDirectory(id, location.directory);
        if (parentID) meta.setParent(id, parentID);
      }
      Object.assign(session.info, { location, projectID });
      events.publish("session.moved", { sessionID: id, projectID, location }, id, location);
      return "moved" as const;
    }) ?? "busy";
  }

  /** Starts a run with `item`, or steers the session's run with it (Pi's `steer`); a resent ID is accepted once. */
  function submitPrompt(session: RuntimeSession, item: InboxUser) {
    if (sessionOperations.has(item.sessionID)) return { type: "busy" } as const;
    const existing = runs.get(item.sessionID);
    if (existing) {
      const known = existing.inbox.find(input => input.item.id === item.id)?.item
        ?? (existing.item.id === item.id ? existing.item : undefined)
        ?? ([...existing.messageIDs.values()].includes(item.id) ? item : undefined);
      if (known) return { type: "accepted", item: known } as const;
      stepInbox(existing, { type: "steered", item, piRunning: existing.phase.type === "running" });
      return { type: "accepted", item } as const;
    }
    const run: Run = {
      item, session, phase: { type: "starting", wait: new AbortController() }, stream: { type: "idle" }, inbox: initialRunInbox(item), steerRequests: Promise.resolve(), ended: new AbortController(), messageIDs: new Map(),
      user: { type: "user", id: item.id, time: item.time, text: item.payload.text, files: item.payload.files },
    };
    runs.set(item.sessionID, run);
    stepLifecycle(item.sessionID, { type: "run-started", now: Date.now() });
    setTimeout(() => void startPrompt(run), 0);
    return { type: "accepted", item } as const;
  }

  /**
   * Runs a Pi slash command from `item`. Pi runs an extension command at once, even mid-run, and
   * refuses one as a steer or follow-up (`agent-session.js` `prompt`, `_throwIfExtensionCommand`),
   * so a working session's extension command goes to Pi's `prompt`; a template or skill joins the
   * run's inbox as any input does.
   */
  function submitCommand(session: RuntimeSession, item: InboxUser, source: PiCommandSource | undefined) {
    if (sessionOperations.has(item.sessionID)) return { type: "busy" } as const;
    if (source !== "extension" || !runs.has(item.sessionID)) return submitPrompt(session, item);
    const { id, location } = session.info;
    void acquire(id, location.directory)
      .then(async ({ rpc, release }) => {
        try {
          await rpc.request({ type: "prompt", message: item.payload.text, images: piImages(item.payload.files) });
          refreshCatalog(location.directory);
        } finally {
          release();
        }
      }, (error: unknown) => {
        console.error(`Pi command failed for ${id}:`, error instanceof Error ? error.name : "unknown error");
        events.publish("tui.toast.show", { message: `Pi could not run ${item.payload.text.split(/\s/, 1)[0]}`, variant: "error" }, undefined, location);
      });
    return { type: "accepted", item } as const;
  }

  function stepInbox(run: Run, event: RunInboxEvent, rpc = run.phase.type === "running" ? run.phase.rpc : undefined) {
    const result = stepRunInbox(run.inbox, event);
    run.inbox = result.inbox;
    return result.effects.flatMap(effect => runInboxEffect(run, effect, rpc));
  }

  /** Runs one inbox effect; hands back the items to resubmit once the run is gone. */
  function runInboxEffect(run: Run, effect: RunInboxEffect, rpc: PiRpc | undefined): InboxUser[] {
    const { sessionID } = run.item;
    const { location } = run.session.info;
    switch (effect.type) {
      case "enqueued": {
        const { id: inboxID, type, payload, delivery } = effect.item;
        events.publish("session.inbox.enqueued", { sessionID, inboxID, item: { type, payload, delivery } }, sessionID, location);
        return [];
      }
      case "send-steer": {
        const { id: inboxID, payload } = effect.item;
        if (!rpc) return [];
        const dropped = () => void stepInbox(run, { type: "steer-dropped", inboxID });
        const request = rpc.request({ type: effect.item.delivery === "queue" ? "follow_up" : "steer", message: payload.text, images: piImages(payload.files) }).then(
          ({ data }) => data.disposition === "handled" && dropped(),
          (error: unknown) => {
            console.error(`Pi steer failed for ${sessionID}:`, error instanceof Error ? error.name : "unknown error");
            dropped();
          },
        );
        run.steerRequests = Promise.all([run.steerRequests, request]);
        return [];
      }
      case "delivered": {
        run.messageIDs.set(effect.key, effect.item.id);
        events.publish("session.inbox.delivered", { sessionID, inboxID: effect.item.id }, sessionID, location);
        const title = effect.item.payload.text.trim().replace(/\s+/g, " ").slice(0, 80);
        if (effect.prompt && run.session.type === "draft" && !run.session.info.title && title) {
          run.session.info.title = title;
          events.publish("session.renamed", { sessionID, title }, sessionID, location);
        }
        return [];
      }
      case "cancelled":
        events.publish("session.inbox.cancelled", { sessionID, inboxID: effect.item.id }, sessionID, location);
        return [];
      case "clear-pi-queue":
        // Written before any resubmitted prompt, so Pi drops these steers before it could deliver them twice.
        void rpc?.request({ type: "clear_queue" }).catch(() => undefined);
        return [];
      case "resubmit":
        return [...effect.items];
    }
  }

  async function startPrompt(run: Run) {
    const { session, item } = run;
    const { sessionID, id: inboxID } = item;
    const directory = session.info.location.directory;
    const { type, payload, delivery } = item;
    let release: (() => void) | undefined;
    events.publish("session.inbox.enqueued", { sessionID, inboxID, item: { type, payload, delivery } }, sessionID, session.info.location);
    try {
      const messages = await sessionMessages(session);
      if (!executionTimes.has(sessionID)) executionTimes.set(sessionID, transcriptExecutionTimes(messages));
      transition(run, { type: "admitted", usage: transcriptUsage(messages) });
      if (run.phase.type !== "starting") return finishPrompt(run, { type: "aborted" });
      const lease = await acquire(sessionID, directory, run.phase.wait.signal);
      const { rpc } = lease;
      release = lease.release;
      const { sessionFile: path } = await rpc.ready;
      if (isStopping(run)) return finishPrompt(run, { type: "aborted" });
      if (session.type === "draft" && session.info.title) await rpc.request({ type: "set_session_name", name: session.info.title });
      if (isStopping(run)) return finishPrompt(run, { type: "aborted" });
      run.phase = { type: "running", rpc, path, release };
      release = undefined;
      void rpc.exited.then(() => {
        if (runs.get(sessionID) === run) void finishPrompt(run, processFailure);
      });
      const prompted = rpc.request({ type: "prompt", message: payload.text, images: piImages(payload.files) });
      // Steers sent while Pi started follow the prompt; Pi delivers them before its first model call.
      stepInbox(run, { type: "pi-running" });
      const { data } = await prompted;
      if (payload.text.startsWith("/")) refreshCatalog(directory);
      if (data.disposition !== "handled" || runs.get(sessionID) !== run) return;
      // A command can report "handled" and start its own agent run via the extension API.
      const { data: state } = await rpc.request({ type: "get_state" });
      if (!state.isStreaming) await finishPrompt(run, { type: "handled", inboxID, outcome: isStopping(run) ? "interrupted" : "succeeded" });
    } catch (error) {
      if (!isStopping(run)) console.error(`Pi prompt failed for ${sessionID}:`, error instanceof Error ? error.name : "unknown error");
      await finishPrompt(run, isStopping(run) ? { type: "aborted" } : processFailure);
    } finally {
      release?.();
    }
  }

  function onPiEvent(sessionID: string, event: PiRpcEvent, rpc: PiRpc) {
    const run = runs.get(sessionID);
    extensionEvents.bind(sessionID, rpc);
    const cwd = known.get(sessionID)?.cwd;
    const location = run?.session.info.location ?? drafts.get(sessionID)?.location ?? (cwd ? { directory: cwd } : undefined);
    if (event.type === "extension_error") {
      // packages/tui/src/app.tsx: the official toast event is scoped by directory.
      events.publish("tui.toast.show", extensionErrorToast(event), undefined, location);
      return;
    }
    if (event.type === "extension_ui_request") {
      extensionUI.onExtensionUIRequest(sessionID, rpc, event, location);
      if (run && (isStopping(run) || run.phase.type === "finishing")) extensionUI.cancelSessionForms(sessionID);
      return;
    }
    if (event.type === "message_end" && event.message.role === "custom") extensionEvents.forward(sessionID, event);
    if (!run || run.phase.type === "finishing") return;
    if (event.type === "thinking_level_changed") catalog.invalidate(run.session.info.location.directory);
    if (event.type === "session_info_changed" && event.name) {
      events.publish("session.renamed", { sessionID, title: event.name }, sessionID, run.session.info.location);
    }
    const now = Date.now();
    const input = { type: "pi", event, now, nextAssistantID: "" } as const;
    if (event.type === "agent_settled") {
      void finishPrompt(run, input);
      return;
    }
    if (event.type === "message_start" && event.message.role === "user") {
      const key = streamedMessageKey(event.message);
      if (run.messageIDs.has(key)) return;
      stepInbox(run, { type: "user-message-started", key });
    }
    if (event.type === "message_start" && event.message.role === "assistant") {
      const nextAssistantID = newBridgeMessageId(now);
      run.messageIDs.set(streamedMessageKey(event.message), nextAssistantID);
      transition(run, { ...input, nextAssistantID });
      return;
    }
    transition(run, input);
  }

  function transition(run: Run, input: SessionStreamInput): SessionRunOutcome | undefined {
    const id = run.item.sessionID;
    const result = stepSessionStream(run.stream, id, input);
    run.stream = result.state;
    let outcome: SessionRunOutcome | undefined;
    for (const { type, data } of result.events) {
      const transient = type.endsWith(".delta") || type === "session.tool.progress" || type === "session.usage.updated";
      const location = type.startsWith("session.execution.") || type === "session.usage.updated" ? undefined : run.session.info.location;
      // packages/core/src/session/projector.ts: start and settlement update separate clocks.
      if (type === "session.execution.started") {
        executionTimes.set(id, { ...executionTimes.get(id), busy: Date.now() });
      } else if (type === "session.execution.succeeded") {
        executionTimes.set(id, { ...executionTimes.get(id), idle: Date.now() });
        outcome = "succeeded";
      } else if (type === "session.execution.interrupted") {
        executionTimes.set(id, { ...executionTimes.get(id), idle: Date.now() });
        outcome = "interrupted";
      } else if (type === "session.execution.failed") {
        executionTimes.set(id, { ...executionTimes.get(id), idle: Date.now() });
        outcome = "failed";
      }
      events.publish(type, data, transient ? undefined : id, location);
    }
    return outcome;
  }

  async function finishPrompt(run: Run, input: SessionStreamInput) {
    if (run.phase.type === "finishing") return;
    const path = "path" in run.phase ? run.phase.path : undefined;
    const rpc = "rpc" in run.phase ? run.phase.rpc : undefined;
    const release = "release" in run.phase ? run.phase.release : undefined;
    run.phase = { type: "finishing", path };
    run.ended.abort();
    extensionUI.cancelSessionForms(run.item.sessionID);
    await run.steerRequests;
    if (path) {
      try {
        if (await saveMessageAliases(path, run.messageIDs)) drafts.delete(run.item.sessionID);
      } catch {
        console.error(`Pi message IDs could not be saved for ${run.item.sessionID}`);
      }
    }
    const outcome = transition(run, input) ?? (input.type === "aborted" ? "interrupted" : input.type === "unavailable" ? "failed" : "succeeded");
    const carried = stepInbox(run, { type: "settled", outcome }, rpc);
    release?.();
    runs.delete(run.item.sessionID);
    stepLifecycle(run.item.sessionID, { type: "run-finished", outcome, now: Date.now() });
    for (const item of carried) submitPrompt(run.session, item);
  }

  async function interruptSession(sessionID: string): Promise<boolean> {
    const run = runs.get(sessionID);
    if (!run) return false;
    if (run.phase.type === "starting") {
      run.phase.wait.abort();
      run.phase = { type: "stopping-start" };
      run.ended.abort();
      extensionUI.cancelSessionForms(sessionID);
      return true;
    }
    if (run.phase.type !== "running") return false;
    const { rpc } = run.phase;
    run.phase = { ...run.phase, type: "stopping" };
    const abort = rpc.request({ type: "abort" });
    run.ended.abort();
    extensionUI.cancelSessionForms(sessionID);
    await abort;
    return true;
  }

  /** Resolves once `sessionID` has no run (packages/core/src/session/session.ts `wait`: `execution.awaitIdle`). */
  function waitIdle(sessionID: string, signal?: AbortSignal): Promise<void> {
    if (!runs.has(sessionID)) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        lifecycleListeners.delete(onChange);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      const onChange = (id: string) => {
        if (id === sessionID && !runs.has(sessionID)) done();
      };
      lifecycleListeners.add(onChange);
      signal?.addEventListener("abort", done, { once: true });
    });
  }

  /** The person's approval for a write `sessionID`'s current run asks for; undefined when it has no run going. */
  function approval(sessionID: string): Approval | undefined {
    const run = runs.get(sessionID);
    if (!run || run.ended.signal.aborted) return;
    const { signal } = run.ended;
    return { signal, ask: (prompt, abort) => extensionUI.confirm(sessionID, prompt, run.session.info.location, AbortSignal.any([signal, abort])) };
  }

  async function generateSessionText(session: RuntimeSession, prompt: string, signal: AbortSignal) {
    const { entries, messages } = await sessionTranscript(session);
    const model = piSessionModel(entries) ?? session.info.model;
    return textGenerator.generate(session.info.location.directory, model, messages, prompt, signal);
  }

  // packages/app/src/session/commands/use-session-commands.tsx: bare /rename regenerates the title.
  async function regenerateSessionTitle(session: RuntimeSession, signal: AbortSignal): Promise<string> {
    const { entries, messages } = await sessionTranscript(session);
    const first = messages.find(message => message.type === "user" && message.text?.trim());
    const fallback = first?.type === "user" ? first.text?.trim().replace(/\s+/g, " ").slice(0, 80).trim() : undefined;
    const model = piSessionModel(entries) ?? session.info.model;
    const generated = model && fallback ? await textGenerator.generate(
      session.info.location.directory, model, messages,
      "Give this conversation a short descriptive title. Return only the title on one line, without quotes.", signal,
    ) : undefined;
    const title = generated?.text.split("\n")[0]?.trim().replace(/^[\"'`]+|[\"'`]+$/g, "").slice(0, 80).trim();
    return title || fallback || session.info.title || "New session";
  }

  async function renameSession(session: RuntimeSession, title: string) {
    const { id, location } = session.info;
    if (sessionOperations.has(id)) return false;
    const child = children.get(id);
    if (session.type === "draft") session.info.title = title;
    else if (child?.acceptingRequests) await child.request({ type: "set_session_name", name: title });
    else {
      // A title remains writable even if Pi or the model is unavailable.
      const renamed = await startIdleOperation(id, async () => {
        if (!await pool.retireIdleSession(piSessionId(id))) return false;
        const entries = await readPiEntries(session.path);
        const entry: SessionInfoEntry = {
          type: "session_info", id: randomBytes(8).toString("hex"), parentId: entries.at(-1)?.id ?? null,
          timestamp: new Date().toISOString(), name: title,
        };
        await appendFile(session.path, `${JSON.stringify(entry)}\n`, { flag: constants.O_WRONLY | constants.O_APPEND });
        return true;
      });
      if (!renamed) return false;
    }
    if (!runs.has(id) || session.type === "draft") events.publish("session.renamed", { sessionID: id, title }, id, location);
    return true;
  }

  async function deleteSession(session: RuntimeSession) {
    const { id, location } = session.info;
    await children.get(id)?.close();
    if (session.type === "saved") {
      await rm(session.path, { force: true });
      await rm(aliasPath(session.path), { force: true });
    }
    drafts.delete(id);
    createdModels.delete(id);
    known.delete(id);
    meta.delete(id);
    lifecycles.delete(id);
    reverts.delete(id);
    extensionEvents.drop(id);
    executionTimes.delete(id);
    events.publish("session.deleted", { sessionID: id }, id, location);
  }

  /**
   * Stages a revert at `messageID` (packages/core/src/session/revert.ts `stage`); undefined when the
   * session has no such message. Pi keeps no file snapshots, so only the transcript boundary is staged.
   */
  async function stageRevert(session: RuntimeSession, messageID: string): Promise<Revert | undefined> {
    const { id, location } = session.info;
    if (!(await sessionMessages(session)).some(message => message.id === messageID)) return;
    const revert = { messageID };
    reverts.set(id, messageID);
    events.publish("session.revert.staged", { sessionID: id, revert }, id, location);
    return revert;
  }

  function clearRevert(session: RuntimeSession) {
    const { id, location } = session.info;
    if (!reverts.delete(id)) return;
    events.publish("session.revert.cleared", { sessionID: id }, id, location);
  }

  /**
   * Commits the staged revert. Official deletes the messages from the boundary on
   * (packages/core/src/session/projector.ts); Pi's session is a tree, so a `custom` entry under the
   * boundary's parent moves Pi's leaf back and the dropped turns stay on an old branch.
   */
  async function commitRevert(session: RuntimeSession) {
    const { id, location } = session.info;
    const to = reverts.get(id);
    if (!to) return;
    if (session.type === "saved") {
      const ids = await readMessageAliases(session.path);
      const boundary = (await readPiEntries(session.path)).find(entry => openCodeEntryId(entry, e => ids.get(e.id)) === to);
      if (!boundary) throw new Error(`Pi revert boundary not found: ${to}`);
      // Pi holds its leaf in memory and appends under it, so its process goes before the leaf moves.
      await children.get(id)?.close();
      const entry: CustomEntry = {
        type: "custom", customType: "daisy-bloom.revert", data: { to },
        id: randomBytes(8).toString("hex"), parentId: boundary.parentId, timestamp: new Date().toISOString(),
      };
      await appendFile(session.path, `${JSON.stringify(entry)}\n`);
    }
    reverts.delete(id);
    events.publish("session.revert.committed", { sessionID: id, to }, id, location);
  }

  function markSessionViewed(session: RuntimeSession, idle: number): number {
    const viewed = meta.markViewed(session.info.id, idle);
    stepLifecycle(session.info.id, { type: "viewed", at: viewed });
    events.publish("session.viewed", { sessionID: session.info.id, idle: viewed }, session.info.id, session.info.location);
    return viewed;
  }

  async function sessionStatus(session: RuntimeSession): Promise<SessionStatusSnapshot> {
    const tracked = lifecycles.get(session.info.id);
    if (tracked) return projectSessionStatus(tracked);
    const details = await sessionDetails(session);
    const derived = initialSessionLifecycle(details);
    lifecycles.set(session.info.id, derived);
    return projectSessionStatus(derived);
  }

  async function waitForSessionStatus(
    session: RuntimeSession,
    waitOptions: { until?: ReadonlySet<SessionStatusName>; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<{ type: "matched" | "timeout" | "aborted"; snapshot: SessionStatusSnapshot }> {
    const targets = waitOptions.until ?? DEFAULT_SETTLED_STATUSES;
    const initial = await sessionStatus(session);
    if (targets.has(initial.status)) return { type: "matched", snapshot: initial };
    if (waitOptions.signal?.aborted) return { type: "aborted", snapshot: initial };

    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let done = false;
      const finish = (type: "matched" | "timeout" | "aborted", snapshot: SessionStatusSnapshot) => {
        if (done) return;
        done = true;
        lifecycleListeners.delete(onChange);
        clearTimeout(timer);
        waitOptions.signal?.removeEventListener("abort", onAbort);
        resolve({ type, snapshot });
      };
      const onChange = (id: string, state: SessionLifecycleState) => {
        if (id !== session.info.id) return;
        const snapshot = projectSessionStatus(state);
        if (targets.has(snapshot.status)) finish("matched", snapshot);
      };
      const onAbort = () => {
        const current = lifecycles.get(session.info.id);
        finish("aborted", current ? projectSessionStatus(current) : initial);
      };
      lifecycleListeners.add(onChange);
      waitOptions.signal?.addEventListener("abort", onAbort, { once: true });
      if (waitOptions.timeoutMs !== undefined) {
        timer = setTimeout(() => {
          const current = lifecycles.get(session.info.id);
          finish("timeout", current ? projectSessionStatus(current) : initial);
        }, waitOptions.timeoutMs);
        timer.unref();
      }
      // Re-check after subscribing in case the state changed before the listener attached.
      const latest = lifecycles.get(session.info.id);
      if (latest) {
        const snapshot = projectSessionStatus(latest);
        if (targets.has(snapshot.status)) finish("matched", snapshot);
      }
    });
  }

  function openSessionTab(session: RuntimeSession, focus = false): void {
    if (focus) markSessionViewed(session, Date.now());
    events.publishExtension("pi.session.open", {
      sessionID: session.info.id,
      parentID: session.info.parentID ?? null,
      directory: session.info.location.directory,
      focus,
    });
  }

  async function close(): Promise<void> {
    await Promise.all([pool.close(), textGenerator.close()]);
    meta.close();
  }

  return {
    version, events, pool, catalog, extensionUI,
    catalogPool: {
      async acquire(sessionID: string, directory: string) {
        if (sessionOperations.has(sessionID)) throw new Error("Pi session is running exclusive work");
        const { rpc, release } = await acquire(sessionID, directory);
        return { request: rpc.request.bind(rpc), release };
      },
      sessions: pool.sessions,
    },
    resolveSessionCwd: async (id: string) => (await findSession(id))?.info.location.directory,
    createSession, importSession, importPiSession, forkSession, forkEntries, findSession, listSessions, sessionMessages, sessionContext, sessionDetails, submitPrompt, submitCommand, interruptSession, renameSession, deleteSession,
    stageRevert, clearRevert, commitRevert,
    markSessionViewed, sessionStatus, waitForSessionStatus, waitIdle, openSessionTab, close, approval,
    compactSession, runSessionShell, moveSession, generateSessionText, regenerateSessionTitle,
    sessionIsActive: (id: string) => runs.has(id) || sessionOperations.has(id),
    pendingInbox: (id: string): InboxUser[] => runs.get(id)?.inbox.map(input => input.item) ?? [],
    activeSessions: () => Object.fromEntries([...runs.keys()].map(id => [id, { type: "running" }] satisfies [string, Schemas["SessionActive"]])),
  };
}

/** Runtime operations consumed by the session HTTP routes. */
export type BridgeRuntime = ReturnType<typeof createBridgeRuntime>;

const processFailure = { type: "unavailable", error: { type: "pi.unavailable", message: "Pi could not complete the run" } } as const;

function piImages(files: InboxUser["payload"]["files"]) {
  return files?.map(file => ({ type: "image" as const, data: file.data, mimeType: file.mime }));
}

// packages/core/src/session/projector.ts `forkTitle`.
function forkTitle(title?: string) {
  if (title === undefined) return;
  const match = /^(.+) \(fork #(\d+)\)$/.exec(title);
  if (match) return `${match[1]} (fork #${Number.parseInt(match[2]!, 10) + 1})`;
  return `${title} (fork #1)`;
}

function isStopping(run: Run) {
  return run.phase.type === "stopping" || run.phase.type === "stopping-start";
}

async function readPiEntries(path: string): Promise<SessionEntry[]> {
  return activePiBranch(await readAllPiEntries(path));
}

/** Every entry of a Pi session file, on all branches of its tree, in file order. */
export async function readAllPiEntries(path: string): Promise<SessionEntry[]> {
  const body = await readFile(path, "utf8").catch(() => "");
  return body.split("\n").flatMap(line => {
    if (!line) return [];
    try {
      // SAFETY: Pi owns this JSONL file and its documented entry format. A concurrent append can leave a partial line.
      const entry = JSON.parse(line) as FileEntry;
      return entry && entry.type !== "session" && typeof entry.id === "string" && typeof entry.timestamp === "string" ? [entry] : [];
    } catch {
      return [];
    }
  });
}

async function readMessageAliases(path: string): Promise<Map<string, string>> {
  try {
    const data: unknown = JSON.parse(await readFile(aliasPath(path), "utf8"));
    if (!data || typeof data !== "object") return new Map();
    return new Map(Object.entries(data).flatMap(([key, value]) => typeof value === "string" ? [[key, value]] : []));
  } catch {
    return new Map();
  }
}

async function saveMessageAliases(path: string, liveIDs: Map<string, string>): Promise<boolean> {
  const entries = await readPiEntries(path);
  if (!entries.length) return false;
  const aliases = await readMessageAliases(path);
  const oldSize = aliases.size;
  for (const entry of entries) {
    if (entry.type !== "message" || aliases.has(entry.id)) continue;
    const id = liveIDs.get(streamedMessageKey(entry.message));
    if (id) aliases.set(entry.id, id);
  }
  if (aliases.size !== oldSize) {
    const target = aliasPath(path);
    const temp = `${target}.${process.pid}.tmp`;
    await writeFile(temp, JSON.stringify(Object.fromEntries(aliases)), { mode: 0o600 });
    await renameFile(temp, target);
  }
  return true;
}

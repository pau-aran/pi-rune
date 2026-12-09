// Pi's built-in slash commands (`pi-coding-agent` `dist/core/slash-commands.js`) run by the bridge.
// Pi's RPC mode does not run these: they are its TUI's own. The bridge lists the ones Daisy Bloom has
// no `/` command for in `GET /api/command` and runs each in `POST /api/session/:id/command`, from
// Pi's RPC, the session's files and Pi's own settings. A Pi catalog command of the same name wins.

import { randomUUID } from "node:crypto";
import { copyFile, readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { getAgentDir, ProjectTrustStore, SettingsManager, type RpcExtensionUIResponse, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { isThinkingLevel, type CommandInfo } from "./catalog/map";
import type { EventData } from "./events";
import { readAllPiEntries, type BridgeRuntime } from "./runtime";
import { activePiBranch, piContentText } from "./translate/session/history";

type Session = NonNullable<Awaited<ReturnType<BridgeRuntime["findSession"]>>>;
type Variant = EventData<"tui.toast.show">["variant"];

/** What a built-in command uses of the bridge runtime. */
export type PiCommandRuntime = Pick<BridgeRuntime,
  | "version" | "events" | "catalog" | "catalogPool" | "extensionUI" | "findSession" | "openSessionTab"
  | "renameSession" | "forkSession" | "forkEntries" | "importSession" | "importPiSession" | "sessionDetails" | "sessionMessages"
>;

type Context = {
  runtime: PiCommandRuntime;
  session: Session;
  args: string;
  toast: (message: string, variant?: Variant) => void;
  /** A Daisy Bloom command (`apps/desktop/src/shell/commands/mod.rs` and each feature's `Feature::register`). */
  desktop: (command: string) => void;
  /** Longer output, as an extension's displayed message (`pi.message`). */
  say: (text: string) => void;
};

type BuiltinCommand = {
  /** Shown in `/` completion; absent for commands Daisy Bloom already has as its own. */
  description?: string;
  run: (context: Context) => Promise<void> | void;
};

const PI_ISSUES = "https://github.com/earendil-works/pi/issues";

const BUILTINS: Record<string, BuiltinCommand> = {
  settings: { description: "Open Settings", run: openDesktop("settings", "Pi's settings are in Daisy Bloom's Settings") },
  "scoped-models": { description: "Show Pi's scoped models and open Settings", run: scopedModels },
  thinking: { description: "Show or set the thinking level: /thinking [level]", run: thinking },
  tree: { description: "Branch into a new session from an earlier prompt in this session's tree", run: tree },
  import: { description: "Import an exported session (OpenCode JSON or Pi JSONL): /import <path>", run: importSession },
  share: { description: "Export the session as an HTML file to share", run: share },
  bug: { description: "Show where to report a Pi bug", run: bug },
  copy: { description: "Copy the last agent reply", run: copy },
  name: { description: "Show or set the session name: /name [title]", run: name },
  session: { description: "Show session info and stats", run: sessionInfo },
  changelog: { description: "Show Pi's latest changelog entry", run: changelog },
  hotkeys: { description: "Show keyboard shortcuts", run: openDesktop("settings", "Keyboard shortcuts are in Settings › Shortcuts") },
  clone: { description: "Duplicate the session at its current position", run: clone },
  trust: { description: "Show or save Pi's trust for this project: /trust [status|always|never]", run: trust },
  login: { description: "Connect a provider", run: openDesktop("provider.connect", "Connect a provider to sign in") },
  logout: { description: "Disconnect a provider", run: openDesktop("settings", "Disconnect a provider in Settings › Providers") },
  resume: { description: "Switch to another session", run: openDesktop("sessions", "Pick a session to resume") },
  // Daisy Bloom has no command that quits the app.
  quit: { description: "Quit Daisy Bloom", run: ({ toast }) => toast("Quit Daisy Bloom from its window or app menu") },
  // Daisy Bloom's own `/new`, `/model`, `/fork`, `/compact`, `/reload` and `/export` run before a request is sent.
  new: { run: openDesktop("session.new") },
  model: { run: openDesktop("model") },
  fork: { run: openDesktop("session.fork") },
  compact: { run: openDesktop("session.compact") },
  reload: { run: openDesktop("config.reload") },
  export: { run: exportSession },
};

/** Pi's built-ins Daisy Bloom has no `/` command for and `catalog` does not shadow, as `/api/command` rows. */
export function piBuiltinCommands(catalog: readonly CommandInfo[]): CommandInfo[] {
  const taken = new Set(catalog.map(command => command.name));
  return Object.entries(BUILTINS).flatMap(([name, { description }]) =>
    description && !taken.has(name) ? [{ name, description }] : []);
}

/** Whether `/name` is a Pi built-in this module runs. */
export function isPiBuiltinCommand(name: string): boolean {
  return Object.hasOwn(BUILTINS, name);
}

/** Runs Pi's built-in `/name args` for `session`, reporting the result and any failure as toasts. */
export async function runPiBuiltinCommand(runtime: PiCommandRuntime, session: Session, name: string, args: string): Promise<void> {
  const { id: sessionID, location } = session.info;
  const toast = (message: string, variant: Variant = "info") =>
    runtime.events.publish("tui.toast.show", { message, variant }, undefined, location);
  const context: Context = {
    runtime, session, args: args.trim(), toast,
    desktop: command => runtime.events.publish("tui.command.execute", { command }, undefined, location),
    say: text => runtime.events.publishExtension("pi.message", { sessionID, customType: `pi-command:${name}`, content: text, display: true, details: null }),
  };
  try {
    await BUILTINS[name]!.run(context);
  } catch (error) {
    toast(`/${name} failed: ${error instanceof Error ? error.message : "unknown error"}`, "error");
  }
}

function openDesktop(command: string, hint?: string): BuiltinCommand["run"] {
  return ({ desktop, toast }) => {
    desktop(command);
    if (hint) toast(hint);
  };
}

async function withPiRpc<T>({ runtime, session }: Context, run: (rpc: { request: Awaited<ReturnType<PiCommandRuntime["catalogPool"]["acquire"]>>["request"] }) => Promise<T>): Promise<T> {
  const lease = await runtime.catalogPool.acquire(session.info.id, session.info.location.directory);
  try {
    return await run(lease);
  } finally {
    lease.release();
  }
}

function inDirectory({ session }: Context, path: string) {
  return isAbsolute(path) ? path : resolve(session.info.location.directory, path);
}

async function thinking(context: Context) {
  const { runtime, session, args, toast } = context;
  await withPiRpc(context, async rpc => {
    const [{ data: state }, { data: { levels } }] = await Promise.all([
      rpc.request({ type: "get_state" }),
      rpc.request({ type: "get_available_thinking_levels" }),
    ]);
    if (!args) return toast(`Thinking level: ${state.thinkingLevel} (available: ${levels.join(", ")})`);
    if (!isThinkingLevel(args) || !levels.includes(args)) {
      return toast(`Unknown thinking level "${args}" (available: ${levels.join(", ")})`, "error");
    }
    await rpc.request({ type: "set_thinking_level", level: args });
    const { id: sessionID, location } = session.info;
    runtime.catalog.invalidate(location.directory);
    // As `POST /api/session/:id/model` reports a pick (routes/catalog.ts).
    if (state.model) {
      runtime.events.publish("session.model.selected", { sessionID, model: { id: state.model.id, providerID: state.model.provider, variant: args } }, sessionID);
    }
    toast(`Thinking level set to ${args}`, "success");
  });
}

async function name({ runtime, session, args, toast }: Context) {
  if (!args) return toast(session.info.title ? `Session name: ${session.info.title}` : "This session has no name yet");
  await runtime.renameSession(session, args);
  toast(`Session renamed to ${args}`, "success");
}

async function copy({ runtime, session, toast }: Context) {
  const messages = await runtime.sessionMessages(session);
  const reply = messages.findLast(message => message.type === "assistant" && message.content.some(part => part.type === "text"));
  const text = reply?.type === "assistant" ? reply.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n") : "";
  if (!text.trim()) return toast("No agent reply to copy yet", "error");
  runtime.events.publishExtension("pi.clipboard.copy", { sessionID: session.info.id, text });
  toast("Copied the last agent reply", "success");
}

async function clone({ runtime, session, toast }: Context) {
  if (session.type === "draft") return toast("This session has nothing to clone yet", "error");
  await openCreated(runtime, await runtime.forkSession(session));
  toast("Cloned the session into a new tab", "success");
}

async function openCreated(runtime: PiCommandRuntime, info: { id: string } | undefined, text?: string) {
  const created = info && await runtime.findSession(info.id);
  if (!created) throw new Error("the new session was not found");
  runtime.openSessionTab(created, true);
  if (text) runtime.events.publishExtension("pi.editor.set", { sessionID: created.info.id, text });
}

async function sessionInfo({ runtime, session, toast, say }: Context) {
  const [details, messages] = await Promise.all([runtime.sessionDetails(session), runtime.sessionMessages(session)]);
  const count = (type: string) => messages.filter(message => message.type === type).length;
  const tools = messages.reduce((total, message) => total + (message.type === "assistant" ? message.content.filter(part => part.type === "tool").length : 0), 0);
  const { input, output, reasoning, cache } = details.tokens;
  const model = details.model ? `${details.model.providerID}/${details.model.id}${details.model.variant ? ` (${details.model.variant})` : ""}` : "default";
  const title = details.title ?? "Untitled session";
  say([
    `**${title}**`,
    `- ID: ${details.id}`,
    `- Directory: ${details.location.directory}`,
    `- Model: ${model}`,
    `- Messages: ${count("user")} user, ${count("assistant")} assistant, ${tools} tool calls`,
    `- Tokens: ${input} input, ${output} output, ${reasoning} reasoning, ${cache.read} cache read, ${cache.write} cache write`,
    `- Cost: $${details.cost.toFixed(4)}`,
  ].join("\n"));
  toast(`${title}: ${count("user")} prompts, ${input + output + reasoning} tokens, $${details.cost.toFixed(4)}`);
}

/**
 * Pi's `/tree` moves the session's leaf in place. Daisy Bloom keeps a session's transcript by its
 * events, so the bridge branches into a new session from the chosen prompt instead, and puts that
 * prompt in its composer to edit and resend, as Pi's tree does for a user message.
 */
async function tree(context: Context) {
  const { runtime, session, toast } = context;
  const entries = session.type === "saved" ? await readAllPiEntries(session.path) : [];
  const active = new Set(activePiBranch(entries).map(entry => entry.id));
  const prompts = entries.flatMap(entry =>
    entry.type === "message" && entry.message.role === "user" ? [{ entry, text: piContentText(entry.message.content) }] : []);
  if (!prompts.length) return toast("This session has no prompts to branch from yet", "error");
  const options = prompts.map(({ entry, text }, index) =>
    `${index + 1}. ${text.trim().split("\n", 1)[0]!.slice(0, 60)}${active.has(entry.id) ? "" : " (other branch)"}`);
  const choice = await select(context, "Branch from which prompt?", options);
  const chosen = choice === undefined ? undefined : prompts[options.indexOf(choice)];
  if (!chosen) return;
  await openCreated(runtime, await runtime.forkEntries(session, pathTo(entries, chosen.entry.parentId)), chosen.text);
  toast(`Branched from prompt ${choice} into a new tab`, "success");
}

/** The root-to-`id` path of Pi's tree; parents come before their children in the file. */
function pathTo(entries: readonly SessionEntry[], id: string | null): SessionEntry[] {
  const at = id === null ? -1 : entries.findIndex(entry => entry.id === id);
  return at < 0 ? [] : activePiBranch(entries.slice(0, at + 1));
}

/** Asks the person to pick one of `options` in the session's form dock; undefined when dismissed. */
function select({ runtime, session }: Context, title: string, options: string[]): Promise<string | undefined> {
  const { promise, resolve: answer } = Promise.withResolvers<string | undefined>();
  const peer = {
    exited: new Promise<undefined>(() => {}),
    sendExtensionUIResponse: async (response: RpcExtensionUIResponse) => answer("value" in response ? response.value : undefined),
  };
  const request = { type: "extension_ui_request", id: `pi-command-${randomUUID()}`, method: "select", title, options } as const;
  runtime.extensionUI.onExtensionUIRequest(session.info.id, peer, request, session.info.location);
  return promise;
}

async function importSession(context: Context) {
  const { runtime, session, args, toast } = context;
  if (!args) return toast("Usage: /import <path to an exported session>", "error");
  const text = await readFile(inDirectory(context, args), "utf8");
  const exported = parseExport(text);
  const info = exported
    ? await runtime.importSession(exported.directory ?? session.info.location.directory, exported.info, exported.messages)
    : await runtime.importPiSession(text);
  await openCreated(runtime, info);
  toast(`Imported ${args}`, "success");
}

/** An exported OpenCode session (`{ info, messages }`), or undefined for anything else, such as Pi JSONL. */
function parseExport(text: string) {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return;
  }
  if (!raw || typeof raw !== "object" || !("info" in raw) || !("messages" in raw)) return;
  const { info, messages } = raw;
  if (!info || typeof info !== "object" || !Array.isArray(messages)) return;
  const location = "location" in info && info.location && typeof info.location === "object" && "directory" in info.location ? info.location.directory : undefined;
  const directory = typeof location === "string" && isAbsolute(location) ? location : undefined;
  return { info: info as Record<string, unknown>, messages: messages as unknown[], directory };
}

async function exportSession(context: Context) {
  const { session, args, toast } = context;
  const target = args ? inDirectory(context, args) : undefined;
  // Pi's `/export file.jsonl` writes the session file itself; its RPC exports only HTML.
  if (target?.endsWith(".jsonl")) {
    if (session.type === "draft") return toast("This session has nothing to export yet", "error");
    await copyFile(session.path, target);
    return toast(`Exported to ${target}`, "success");
  }
  const { data } = await withPiRpc(context, rpc => rpc.request({ type: "export_html", ...(target ? { outputPath: target } : {}) }));
  toast(`Exported to ${data.path}`, "success");
}

async function share(context: Context) {
  const { data } = await withPiRpc(context, rpc => rpc.request({ type: "export_html" }));
  // Pi uploads shares with its own Radius or GitHub login, which Daisy Bloom does not hold.
  context.toast(`Exported to ${data.path}. Share this file to share the session.`, "success");
}

function scopedModels({ session, desktop, toast }: Context) {
  const models = SettingsManager.create(session.info.location.directory, getAgentDir()).getEnabledModels();
  desktop("settings");
  toast(models?.length ? `Pi's scoped models: ${models.join(", ")}. Change them in Settings › Models.` : "Pi has no scoped models; choose them in Settings › Models.");
}

function trust({ session, args, toast }: Context) {
  const directory = session.info.location.directory;
  const store = new ProjectTrustStore(getAgentDir());
  if (args === "always" || args === "never") {
    store.set(directory, args === "always");
    return toast(args === "always" ? `Pi trusts ${directory}` : `Pi distrusts ${directory}`, "success");
  }
  if (args && args !== "status") return toast("Usage: /trust [status|always|never]", "error");
  const decision = store.get(directory);
  toast(decision === null ? `No Pi trust decision saved for ${directory}` : `Pi ${decision ? "trusts" : "distrusts"} ${directory}`);
}

async function changelog({ toast, say }: Context) {
  const text = await readFile(join(dirname(Bun.resolveSync("@earendil-works/pi-coding-agent", import.meta.dir)), "..", "CHANGELOG.md"), "utf8");
  const [, heading, notes] = /^## (.+)\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(text) ?? [];
  if (!heading) return toast("Pi's changelog has no entries", "error");
  say(`## ${heading}\n${notes}`.trim());
  toast(`Pi changelog: ${heading}`);
}

function bug({ runtime, toast }: Context) {
  toast(`Report Pi bugs at ${PI_ISSUES} with your \`pi --version\` and Daisy Bloom bridge ${runtime.version}`);
}

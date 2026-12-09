import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RpcCommand } from "@earendil-works/pi-coding-agent";
// Pi's own list of its TUI's slash commands; the package exports no subpath for it.
import { BUILTIN_SLASH_COMMANDS } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/slash-commands.js";
import { buildCatalogSnapshot } from "./catalog/map";
import { CatalogStore } from "./catalog/store";
import { EventBus } from "./events";
import type { components } from "./opencode-api";
import { isPiBuiltinCommand, piBuiltinCommands, runPiBuiltinCommand, type PiCommandRuntime } from "./pi-commands";
import { createExtensionUI } from "./translate/extension-ui";

type Schemas = components["schemas"];
type Message = Schemas["Session.Message.Info"];
type Session = Parameters<typeof runPiBuiltinCommand>[1];

// Daisy Bloom's own `/` commands that share a Pi built-in's name (`.slash(...)` in apps/desktop).
const DAISY_BLOOM_SLASH = ["new", "model", "fork", "compact", "reload", "export"];

let root = "";
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "daisy-bloom-pi-commands-"));
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  await mkdir(join(root, "agent"), { recursive: true });
  await mkdir(join(root, "project"), { recursive: true });
});

afterAll(async () => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  await rm(root, { recursive: true, force: true });
});

function sessionInfo(id = "ses_1", title?: string): Schemas["Session.Info"] {
  return {
    id, title, agent: "pi", projectID: "prj", location: { directory: join(root, "project") }, time: { created: 1, updated: 1 },
    cost: 0.0123, tokens: { input: 100, output: 40, reasoning: 10, cache: { read: 5, write: 2 } },
    model: { id: "claude", providerID: "anthropic", variant: "high" },
  };
}

const assistant = (text: string): Message => ({
  type: "assistant", id: `msg_a_${text}`, time: { created: 2 }, agent: "pi", model: { id: "claude", providerID: "anthropic" },
  content: [{ type: "reasoning", text: "thinking" }, { type: "text", text }],
});

/** A runtime stub that records what each built-in asks of the bridge and of Pi. */
function harness(options: { session?: Session; messages?: Message[]; rpc?: Record<string, unknown> } = {}) {
  const events = new EventBus();
  const toasts: { message: string; variant: string }[] = [];
  const published: { type: string; data: unknown }[] = [];
  events.publish = (type, data) => {
    if (type === "tui.toast.show") toasts.push(data as never);
    else published.push({ type, data });
  };
  const extension: { type: string; data: unknown }[] = [];
  events.publishExtension = (type, data) => void extension.push({ type, data });
  const requests: RpcCommand[] = [];
  const replies: Record<string, unknown> = {
    get_state: { thinkingLevel: "medium", model: { id: "claude", provider: "anthropic" } },
    get_available_thinking_levels: { levels: ["off", "low", "medium", "high"] },
    export_html: { path: "/tmp/session.html" },
    ...options.rpc,
  };
  const rpc = { request: async (command: RpcCommand) => (requests.push(command), { data: replies[command.type] }) };
  const session: Session = options.session ?? { type: "draft", info: sessionInfo() };
  const created = new Map<string, Session>();
  const calls: unknown[][] = [];
  const invalidated: (string | undefined)[] = [];
  const catalog = new CatalogStore({ probe: async () => buildCatalogSnapshot({ state: { model: undefined, thinkingLevel: "off" }, models: [], commands: [] }) });
  catalog.invalidate = directory => void invalidated.push(directory);
  const make = (id: string) => {
    const made: Session = { type: "draft", info: sessionInfo(id) };
    created.set(id, made);
    return made.info;
  };
  const runtime = {
    version: "test-bridge",
    events,
    catalog,
    catalogPool: { acquire: async () => ({ ...rpc, release() {} }) },
    extensionUI: createExtensionUI(events, undefined),
    findSession: async (id: string) => created.get(id),
    openSessionTab: (opened: Session, focus?: boolean) => void calls.push(["open", opened.info.id, focus]),
    renameSession: async (_: Session, title: string) => void calls.push(["rename", title]),
    forkSession: async () => make("ses_clone"),
    forkEntries: async (_: Session, entries: { id: string }[]) => (calls.push(["forkEntries", entries.map(entry => entry.id)]), make("ses_branch")),
    importSession: async (directory: string, info: unknown, messages: unknown[]) => (calls.push(["importSession", directory, info, messages.length]), make("ses_imported")),
    importPiSession: async (jsonl: string) => (calls.push(["importPiSession", jsonl.split("\n", 1)[0]]), make("ses_cli_pi")),
    sessionDetails: async (s: Session) => s.info,
    sessionMessages: async () => options.messages ?? [],
  } as unknown as PiCommandRuntime;
  const run = (name: string, args = "") => runPiBuiltinCommand(runtime, session, name, args);
  return { runtime, run, session, toasts, published, extension, requests, calls, invalidated };
}

describe("Pi built-in commands in the catalog", () => {
  test("every Pi TUI slash command is run by the bridge", () => {
    expect(BUILTIN_SLASH_COMMANDS.map(command => command.name).filter(name => !isPiBuiltinCommand(name))).toEqual([]);
    expect(isPiBuiltinCommand("worktrees")).toBe(false);
    expect(isPiBuiltinCommand("toString")).toBe(false);
  });

  test("lists the ones Daisy Bloom has no `/` command for, with descriptions, leaving Pi catalog names alone", () => {
    const listed = piBuiltinCommands([{ name: "session", description: "An extension's own /session" }]);
    const names = listed.map(command => command.name);
    expect(names.sort()).toEqual(BUILTIN_SLASH_COMMANDS.map(command => command.name)
      .filter(name => !DAISY_BLOOM_SLASH.includes(name) && name !== "session").sort());
    expect(listed.every(command => typeof command.description === "string" && command.description.length > 0)).toBe(true);
    expect(piBuiltinCommands([]).map(command => command.name)).toContain("session");
  });
});

describe("Pi built-in commands", () => {
  test("/thinking shows the current and available levels", async () => {
    const { run, toasts, requests } = harness();
    await run("thinking");
    expect(toasts).toEqual([{ message: "Thinking level: medium (available: off, low, medium, high)", variant: "info" }]);
    expect(requests.map(request => request.type)).toEqual(["get_state", "get_available_thinking_levels"]);
  });

  test("/thinking <level> sets it on Pi and reports the session's new model variant", async () => {
    const { run, toasts, requests, published, invalidated, session } = harness();
    await run("thinking", "high");
    expect(requests.at(-1)).toEqual({ type: "set_thinking_level", level: "high" });
    expect(published).toEqual([{ type: "session.model.selected", data: { sessionID: "ses_1", model: { id: "claude", providerID: "anthropic", variant: "high" } } }]);
    expect(invalidated).toEqual([session.info.location.directory]);
    expect(toasts).toEqual([{ message: "Thinking level set to high", variant: "success" }]);
  });

  test("/thinking refuses a level the model does not have", async () => {
    const { run, toasts, requests } = harness();
    await run("thinking", "max");
    expect(requests.some(request => request.type === "set_thinking_level")).toBe(false);
    expect(toasts).toEqual([{ message: 'Unknown thinking level "max" (available: off, low, medium, high)', variant: "error" }]);
  });

  test("/name shows or sets the session name", async () => {
    const unnamed = harness();
    await unnamed.run("name");
    expect(unnamed.toasts).toEqual([{ message: "This session has no name yet", variant: "info" }]);

    const named = harness({ session: { type: "draft", info: sessionInfo("ses_1", "Fix the parser") } });
    await named.run("name");
    await named.run("name", "  Parser fixes  ");
    expect(named.calls).toEqual([["rename", "Parser fixes"]]);
    expect(named.toasts.map(toast => toast.message)).toEqual(["Session name: Fix the parser", "Session renamed to Parser fixes"]);
  });

  test("/copy sends the last reply's text to the clipboard, or says there is none", async () => {
    const empty = harness();
    await empty.run("copy");
    expect(empty.extension).toEqual([]);
    expect(empty.toasts).toEqual([{ message: "No agent reply to copy yet", variant: "error" }]);

    const { run, extension, toasts } = harness({ messages: [assistant("first"), { type: "user", id: "msg_u", time: { created: 3 }, text: "more" }, assistant("second")] });
    await run("copy");
    expect(extension).toEqual([{ type: "pi.clipboard.copy", data: { sessionID: "ses_1", text: "second" } }]);
    expect(toasts).toEqual([{ message: "Copied the last agent reply", variant: "success" }]);
  });

  test("/clone duplicates a saved session and opens it focused; a draft has nothing to clone", async () => {
    const draft = harness();
    await draft.run("clone");
    expect(draft.toasts).toEqual([{ message: "This session has nothing to clone yet", variant: "error" }]);

    const { run, calls, toasts } = harness({ session: { type: "saved", info: sessionInfo(), path: join(root, "none.jsonl") } });
    await run("clone");
    expect(calls).toEqual([["open", "ses_clone", true]]);
    expect(toasts).toEqual([{ message: "Cloned the session into a new tab", variant: "success" }]);
  });

  test("/session shows the session's info and stats", async () => {
    const tool = { type: "tool", id: "call", name: "read", executed: true, time: { created: 2 }, state: { status: "completed", input: {}, content: [{ type: "text", text: "x" }] } } as const;
    const messages: Message[] = [
      { type: "user", id: "msg_u", time: { created: 1 }, text: "hi" },
      { ...assistant("done"), content: [tool, { type: "text", text: "done" }] } as Message,
    ];
    const { run, toasts, extension } = harness({ session: { type: "draft", info: sessionInfo("ses_1", "Parser") }, messages });
    await run("session");
    expect(toasts).toEqual([{ message: "Parser: 1 prompts, 150 tokens, $0.0123", variant: "info" }]);
    expect(extension).toEqual([{
      type: "pi.message",
      data: {
        sessionID: "ses_1", customType: "pi-command:session", display: true, details: null,
        content: [
          "**Parser**",
          "- ID: ses_1",
          `- Directory: ${join(root, "project")}`,
          "- Model: anthropic/claude (high)",
          "- Messages: 1 user, 1 assistant, 1 tool calls",
          "- Tokens: 100 input, 40 output, 10 reasoning, 5 cache read, 2 cache write",
          "- Cost: $0.0123",
        ].join("\n"),
      },
    }]);
  });

  test("/tree offers every prompt on every branch and branches from the chosen one into a new tab", async () => {
    const path = join(root, "tree.jsonl");
    const at = (n: number) => new Date(n * 1000).toISOString();
    const user = (id: string, parentId: string | null, text: string) =>
      ({ type: "message", id, parentId, timestamp: at(1), message: { role: "user", content: text, timestamp: 1 } });
    const reply = (id: string, parentId: string) =>
      ({ type: "message", id, parentId, timestamp: at(2), message: { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop", timestamp: 2 } });
    const lines = [
      { type: "session", version: 3, id: "tree", timestamp: at(0), cwd: join(root, "project") },
      user("u1", null, "first prompt"), reply("a1", "u1"),
      user("u2", "a1", "second prompt\nwith details"), reply("a2", "u2"),
      user("u3", "a1", "second retry"), reply("a3", "u3"),
    ];
    await writeFile(path, `${lines.map(line => JSON.stringify(line)).join("\n")}\n`);
    const { runtime, run, calls, extension, toasts } = harness({ session: { type: "saved", info: sessionInfo(), path } });

    const running = run("tree");
    await Bun.sleep(10);
    const [form] = runtime.extensionUI.pendingForms("ses_1");
    expect(form?.fields).toEqual([expect.objectContaining({
      type: "string", title: "Branch from which prompt?",
      options: ["1. first prompt", "2. second prompt (other branch)", "3. second retry"].map(value => ({ value, label: value })),
    })]);
    expect(runtime.extensionUI.replyForm("ses_1", form!.id, { answer: "2. second prompt (other branch)" })).toBe("settled");
    await running;
    expect(calls).toEqual([["forkEntries", ["u1", "a1"]], ["open", "ses_branch", true]]);
    expect(extension).toEqual([{ type: "pi.editor.set", data: { sessionID: "ses_branch", text: "second prompt\nwith details" } }]);
    expect(toasts).toEqual([{ message: "Branched from prompt 2. second prompt (other branch) into a new tab", variant: "success" }]);
  });

  test("/tree does nothing when the person dismisses its form, and says so when there is no prompt yet", async () => {
    const empty = harness();
    await empty.run("tree");
    expect(empty.toasts).toEqual([{ message: "This session has no prompts to branch from yet", variant: "error" }]);

    const path = join(root, "single.jsonl");
    await writeFile(path, `${JSON.stringify({ type: "message", id: "u1", parentId: null, timestamp: new Date(1).toISOString(), message: { role: "user", content: "only", timestamp: 1 } })}\n`);
    const { runtime, run, calls, toasts } = harness({ session: { type: "saved", info: sessionInfo(), path } });
    const running = run("tree");
    await Bun.sleep(10);
    runtime.extensionUI.cancelForm("ses_1", runtime.extensionUI.pendingForms("ses_1")[0]!.id);
    await running;
    expect(calls).toEqual([]);
    expect(toasts).toEqual([]);
  });

  test("/import reads an OpenCode export or a Pi session file relative to the project and opens it", async () => {
    const project = join(root, "project");
    await writeFile(join(project, "export.json"), JSON.stringify({ info: { id: "ses_x", location: { directory: "/elsewhere" } }, messages: [{}, {}] }));
    await writeFile(join(project, "pi.jsonl"), `${JSON.stringify({ type: "session", id: "pi", cwd: project, timestamp: "t" })}\n`);
    const { run, calls, toasts } = harness();
    await run("import", "export.json");
    await run("import", join(project, "pi.jsonl"));
    expect(calls).toEqual([
      ["importSession", "/elsewhere", { id: "ses_x", location: { directory: "/elsewhere" } }, 2],
      ["open", "ses_imported", true],
      ["importPiSession", JSON.stringify({ type: "session", id: "pi", cwd: project, timestamp: "t" })],
      ["open", "ses_cli_pi", true],
    ]);
    expect(toasts.map(toast => toast.variant)).toEqual(["success", "success"]);
  });

  test("/import without a path or with a missing file fails with an error toast", async () => {
    const { run, toasts, calls } = harness();
    await run("import");
    await run("import", "missing.json");
    expect(calls).toEqual([]);
    expect(toasts[0]).toEqual({ message: "Usage: /import <path to an exported session>", variant: "error" });
    expect(toasts[1]).toMatchObject({ message: expect.stringMatching(/^\/import failed: /), variant: "error" });
  });

  test("/export writes HTML through Pi, at a path relative to the project when given, or copies the Pi file for .jsonl", async () => {
    const path = join(root, "export-source.jsonl");
    await writeFile(path, "{\"type\":\"session\"}\n");
    const { run, requests, toasts } = harness({ session: { type: "saved", info: sessionInfo(), path } });
    await run("export");
    await run("export", "out.html");
    await run("export", "copy.jsonl");
    expect(requests).toEqual([{ type: "export_html" }, { type: "export_html", outputPath: join(root, "project", "out.html") }]);
    expect(await readFile(join(root, "project", "copy.jsonl"), "utf8")).toBe("{\"type\":\"session\"}\n");
    expect(toasts.map(toast => toast.message)).toEqual([
      "Exported to /tmp/session.html", "Exported to /tmp/session.html", `Exported to ${join(root, "project", "copy.jsonl")}`,
    ]);
  });

  test("/share exports HTML and says how to share it", async () => {
    const { run, requests, toasts } = harness();
    await run("share");
    expect(requests).toEqual([{ type: "export_html" }]);
    expect(toasts).toEqual([{ message: "Exported to /tmp/session.html. Share this file to share the session.", variant: "success" }]);
  });

  test("Pi's settings, account and session pickers open Daisy Bloom's own commands", async () => {
    const expected: Record<string, string> = {
      settings: "settings", hotkeys: "settings", login: "provider.connect", logout: "settings", resume: "sessions",
      new: "session.new", model: "model", fork: "session.fork", compact: "session.compact", reload: "config.reload",
    };
    for (const [name, command] of Object.entries(expected)) {
      const { run, published, toasts } = harness();
      await run(name);
      expect(published).toEqual([{ type: "tui.command.execute", data: { command } }]);
      expect(toasts.every(toast => toast.variant === "info")).toBe(true);
    }
    const quit = harness();
    await quit.run("quit");
    expect(quit.published).toEqual([]);
    expect(quit.toasts).toEqual([{ message: "Quit Daisy Bloom from its window or app menu", variant: "info" }]);
  });

  test("/scoped-models lists Pi's scoped models and opens Settings", async () => {
    const none = harness();
    await none.run("scoped-models");
    expect(none.toasts).toEqual([{ message: "Pi has no scoped models; choose them in Settings › Models.", variant: "info" }]);

    await writeFile(join(root, "agent", "settings.json"), JSON.stringify({ enabledModels: ["anthropic/claude", "openai/gpt-*"] }));
    try {
      const { run, published, toasts } = harness();
      await run("scoped-models");
      expect(published).toEqual([{ type: "tui.command.execute", data: { command: "settings" } }]);
      expect(toasts).toEqual([{ message: "Pi's scoped models: anthropic/claude, openai/gpt-*. Change them in Settings › Models.", variant: "info" }]);
    } finally {
      await rm(join(root, "agent", "settings.json"));
    }
  });

  test("/trust reports and saves Pi's trust for the project", async () => {
    const { run, toasts } = harness();
    const project = join(root, "project");
    await run("trust");
    await run("trust", "always");
    await run("trust", "status");
    await run("trust", "never");
    await run("trust", "maybe");
    expect(toasts).toEqual([
      { message: `No Pi trust decision saved for ${project}`, variant: "info" },
      { message: `Pi trusts ${project}`, variant: "success" },
      { message: `Pi trusts ${project}`, variant: "info" },
      { message: `Pi distrusts ${project}`, variant: "success" },
      { message: "Usage: /trust [status|always|never]", variant: "error" },
    ]);
    expect(Object.values(JSON.parse(await readFile(join(root, "agent", "trust.json"), "utf8")))).toEqual([false]);
  });

  test("/changelog shows Pi's latest changelog entry", async () => {
    const { run, toasts, extension } = harness();
    await run("changelog");
    expect(toasts).toEqual([{ message: expect.stringMatching(/^Pi changelog: \[\d+\.\d+\.\d+\]/), variant: "info" }]);
    const content = (extension[0]?.data as { content: string }).content;
    expect(content).toStartWith("## [");
    expect(content.slice(3)).not.toContain("\n## [");
  });

  test("/bug says where to report a Pi bug", async () => {
    const { run, toasts } = harness();
    await run("bug", "it crashed");
    expect(toasts).toEqual([{ message: "Report Pi bugs at https://github.com/earendil-works/pi/issues with your `pi --version` and Daisy Bloom bridge test-bridge", variant: "info" }]);
  });

  test("a failing Pi request becomes an error toast", async () => {
    const { runtime, session, toasts } = harness();
    const failing = { ...runtime, catalogPool: { acquire: async () => { throw new Error("Pi is unavailable"); } } } as unknown as PiCommandRuntime;
    await runPiBuiltinCommand(failing, session, "share", "");
    expect(toasts).toEqual([{ message: "/share failed: Pi is unavailable", variant: "error" }]);
  });
});

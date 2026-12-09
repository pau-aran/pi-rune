import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildCatalogSnapshot } from "./catalog/map";
import { CatalogStore } from "./catalog/store";
import { EventBus } from "./events";
import { createBridgeRuntime } from "./runtime";

const FAKE_PI_BIN = resolve(import.meta.dir, "..", "tools", "parity", "fake-pi-rpc.js");
const snapshot = buildCatalogSnapshot({ state: { model: undefined, thinkingLevel: "off" }, models: [], commands: [] });

type Published = { type: string; data: unknown; location?: { directory: string } };

/** A runtime over the parity fake Pi, recording what it publishes and which RPC commands Pi received. */
async function fakePiRuntime(root: string, name: string) {
  const directory = join(root, name);
  const log = join(root, `${name}.rpc.jsonl`);
  await mkdir(directory, { recursive: true });
  const events = new EventBus();
  const published: Published[] = [];
  const publish = events.publish.bind(events);
  events.publish = (type, data, aggregateID, location) => {
    published.push({ type, data, location });
    publish(type, data, aggregateID, location);
  };
  const extension: Published[] = [];
  events.publishExtension = (type, data) => void extension.push({ type, data });
  const runtime = createBridgeRuntime(
    "test",
    async dir => ({ directory: dir, project: { id: "prj_test", directory: dir, canonical: dir } }) as never,
    events,
    new CatalogStore({ probe: async () => snapshot }),
    { spawnOptions: () => ({ env: { FAKE_PI_LOG: log } }) },
  );
  const rpcLog = async () => (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean)
    .map(line => JSON.parse(line) as { type: string; message?: string; streamingBehavior?: string });
  const waitFor = async (match: (event: Published) => boolean, list = published) => {
    for (let i = 0; i < 200; i++) {
      const found = list.find(match);
      if (found) return found;
      await Bun.sleep(25);
    }
    throw new Error("Timed out waiting for an event");
  };
  return { directory, runtime, published, extension, rpcLog, waitFor };
}

const previous = { bin: process.env.DAISY_BLOOM_PI_BIN, sessions: process.env.PI_CODING_AGENT_SESSION_DIR };
let root = "";

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "daisy-bloom-runtime-commands-"));
  process.env.DAISY_BLOOM_PI_BIN = FAKE_PI_BIN;
  process.env.PI_CODING_AGENT_SESSION_DIR = join(root, "sessions");
});

afterAll(async () => {
  for (const [key, value] of [["DAISY_BLOOM_PI_BIN", previous.bin], ["PI_CODING_AGENT_SESSION_DIR", previous.sessions]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(root, { recursive: true, force: true });
});

describe("runtime slash commands", () => {
  test.skipIf(process.platform === "win32")("a slash command refreshes the catalog and tells Daisy Bloom to refetch its `/` list", async () => {
    const { directory, runtime, published, waitFor } = await fakePiRuntime(root, "refresh");
    try {
      const info = await runtime.createSession(directory);
      const session = (await runtime.findSession(info.id))!;
      const time = { created: Date.now() };
      runtime.submitPrompt(session, { id: "msg_1", sessionID: info.id, time, type: "user", payload: { text: "/reload" }, delivery: "steer" });
      await waitFor(event => event.type === "command.updated");
      const refresh = published.filter(event => ["command.updated", "skill.updated", "model.updated"].includes(event.type));
      expect(refresh).toEqual([
        { type: "command.updated", data: {}, location: { directory } },
        { type: "skill.updated", data: {}, location: { directory } },
        { type: "model.updated", data: {}, location: { directory } },
      ]);
      await waitFor(event => event.type === "session.execution.succeeded");
    } finally {
      await runtime.close();
    }
  }, 20_000);

  test.skipIf(process.platform === "win32")("a plain prompt leaves the catalog alone", async () => {
    const { directory, runtime, published, waitFor } = await fakePiRuntime(root, "plain");
    try {
      const info = await runtime.createSession(directory);
      const session = (await runtime.findSession(info.id))!;
      runtime.submitPrompt(session, { id: "msg_2", sessionID: info.id, time: { created: Date.now() }, type: "user", payload: { text: "hello" }, delivery: "steer" });
      await waitFor(event => event.type === "session.execution.succeeded");
      expect(published.some(event => event.type === "command.updated")).toBe(false);
    } finally {
      await runtime.close();
    }
  }, 20_000);

  test.skipIf(process.platform === "win32")("a working session runs an extension command with Pi's `prompt`, never `steer` or `follow_up`", async () => {
    const { directory, runtime, published, rpcLog, waitFor } = await fakePiRuntime(root, "busy-extension");
    try {
      const info = await runtime.createSession(directory);
      const session = (await runtime.findSession(info.id))!;
      const user = (id: string, text: string, delivery: "steer" | "queue") =>
        ({ id, sessionID: info.id, time: { created: Date.now() }, type: "user", payload: { text }, delivery }) as const;
      runtime.submitPrompt(session, user("msg_run", "slow", "steer"));
      await waitFor(event => event.type === "session.text.delta");
      runtime.submitCommand(session, user("msg_ext", "/ext-status now", "steer"), "extension");
      runtime.submitCommand(session, user("msg_extq", "/ext-status later", "queue"), "extension");
      runtime.submitCommand(session, user("msg_tpl", "/review", "queue"), "prompt");
      runtime.submitCommand(session, user("msg_skill", "/skill:tdd go", "steer"), "skill");
      const delivery = async () => (await rpcLog()).filter(command => ["prompt", "steer", "follow_up"].includes(command.type));
      for (let i = 0; i < 100 && (await delivery()).length < 5; i++) await Bun.sleep(25);
      const sent = (await delivery()).map(({ type, message }) => [type, message]);
      // An extension command reaches Pi without waiting for the inbox, so the two orders interleave.
      expect(sent.sort()).toEqual([
        ["follow_up", "/review"],
        ["prompt", "/ext-status later"],
        ["prompt", "/ext-status now"],
        ["prompt", "slow"],
        ["steer", "/skill:tdd go"],
      ]);
      // Only the template and skill join the run's inbox; an extension command is never queued there.
      const enqueued = published.filter(event => event.type === "session.inbox.enqueued").map(event => (event.data as { inboxID: string }).inboxID);
      expect(enqueued).toEqual(["msg_run", "msg_tpl", "msg_skill"]);
      expect(published.some(event => event.type === "tui.toast.show")).toBe(false);
      await runtime.interruptSession(info.id);
    } finally {
      await runtime.close();
    }
  }, 20_000);

  test.skipIf(process.platform === "win32")("an idle session runs any command as a new prompt, whatever its delivery", async () => {
    const { directory, runtime, rpcLog, waitFor } = await fakePiRuntime(root, "idle-commands");
    try {
      const info = await runtime.createSession(directory);
      const session = (await runtime.findSession(info.id))!;
      runtime.submitCommand(session, { id: "msg_q", sessionID: info.id, time: { created: Date.now() }, type: "user", payload: { text: "/review" }, delivery: "queue" }, "prompt");
      await waitFor(event => event.type === "session.execution.succeeded");
      expect((await rpcLog()).filter(command => command.type === "prompt").map(command => command.message)).toEqual(["/review"]);
    } finally {
      await runtime.close();
    }
  }, 20_000);

  test.skipIf(process.platform === "win32")("an extension command that throws shows an error toast in its project", async () => {
    const { directory, runtime, waitFor } = await fakePiRuntime(root, "extension-error");
    try {
      const info = await runtime.createSession(directory);
      const session = (await runtime.findSession(info.id))!;
      runtime.submitCommand(session, { id: "msg_boom", sessionID: info.id, time: { created: Date.now() }, type: "user", payload: { text: "/ext-boom" }, delivery: "steer" }, "extension");
      expect(await waitFor(event => event.type === "tui.toast.show")).toEqual({
        type: "tui.toast.show", data: { message: "Pi extension boom.ts failed in command:ext-boom: boom", variant: "error" }, location: { directory },
      });
      await waitFor(event => event.type === "session.execution.succeeded");
    } finally {
      await runtime.close();
    }
  }, 20_000);
});

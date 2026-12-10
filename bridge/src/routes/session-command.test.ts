import { describe, expect, test } from "bun:test";
import { buildCatalogSnapshot, type PiSlashCommand } from "../catalog/map";
import { CatalogStore } from "../catalog/store";
import { EventBus } from "../events";
import type { components } from "../opencode-api";
import type { BridgeRuntime } from "../runtime";
import { createSessionRoutes } from "./session";

type InboxUser = components["schemas"]["Session.Inbox.User"];

const sourceInfo = { path: "/x", source: "auto", scope: "user", origin: "top-level" } as const;
const commands: PiSlashCommand[] = [
  { name: "worktrees", description: "Manage worktrees", source: "extension", sourceInfo },
  { name: "review", description: "Review the diff", source: "prompt", sourceInfo },
  { name: "skill:tdd", description: "Test-driven development", source: "skill", sourceInfo },
  // An extension's `/trust` shadows Pi's built-in of that name, as Pi's own catalog lookup would.
  { name: "trust", description: "An extension's trust command", source: "extension", sourceInfo },
];
const snapshot = buildCatalogSnapshot({ state: { model: undefined, thinkingLevel: "off" }, models: [], commands });
const info = {
  id: "ses_1", agent: "pi", projectID: "prj", location: { directory: "/tmp/project" }, time: { created: 1, updated: 1 },
  cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
} satisfies components["schemas"]["Session.Info"];

/** Session routes over a runtime stub that records each command it is asked to run. */
function commandRoutes(busy: boolean) {
  const submitted: { item: InboxUser; source: string | undefined }[] = [];
  const toasts: unknown[] = [];
  const events = new EventBus();
  events.publish = (type, data) => void toasts.push({ type, data });
  const runtime = {
    events,
    catalog: new CatalogStore({ probe: async () => snapshot }),
    findSession: async (id: string) => id === info.id ? { type: "draft", info } : undefined,
    sessionIsActive: () => busy,
    commitRevert: async () => {},
    submitCommand: (_session: unknown, item: InboxUser, source: string | undefined) => {
      submitted.push({ item, source });
      return { type: "accepted", item };
    },
  } as unknown as BridgeRuntime;
  const routes = createSessionRoutes(runtime);
  const post = (body: unknown) => {
    const url = new URL("http://127.0.0.1/api/session/ses_1/command");
    const route = routes.find(r => r.method === "POST" && r.pattern.test(url))!;
    return route.handle(new Request(url.href, { method: "POST", body: JSON.stringify(body) }), undefined as never);
  };
  return { post, submitted, toasts };
}

describe("POST /api/session/:id/command", () => {
  test("accepts `delivery: \"queue\"` and passes each command's catalog source to the runtime", async () => {
    const { post, submitted } = commandRoutes(true);
    expect((await post({ name: "worktrees", text: "list", delivery: "queue" })).status).toBe(204);
    expect((await post({ name: "review", text: "", delivery: "queue" })).status).toBe(204);
    expect((await post({ name: "skill:tdd", text: "go", delivery: "steer" })).status).toBe(204);
    expect((await post({ name: "skill", text: "tdd now" })).status).toBe(204);
    expect(submitted.map(({ item, source }) => [item.payload.text, item.delivery, source])).toEqual([
      ["/worktrees list", "queue", "extension"],
      ["/review", "queue", "prompt"],
      ["/skill:tdd go", "steer", "skill"],
      ["/skill:tdd now", "steer", "skill"],
    ]);
  });

  test("answers 404 for a command Pi does not have", async () => {
    const { post, submitted } = commandRoutes(false);
    const response = await post({ name: "missing", text: "" });
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ _tag: "CommandNotFoundError", command: "missing" });
    expect(submitted).toEqual([]);
  });

  test("runs a Pi built-in in the bridge instead of sending it to Pi", async () => {
    const { post, submitted, toasts } = commandRoutes(true);
    expect((await post({ name: "name", text: "", delivery: "queue" })).status).toBe(204);
    await Bun.sleep(0);
    expect(submitted).toEqual([]);
    expect(toasts).toEqual([{ type: "tui.toast.show", data: { message: "This session has no name yet", variant: "info" } }]);
  });

  test("sends a Pi catalog command that shares a built-in's name to Pi", async () => {
    const { post, submitted, toasts } = commandRoutes(false);
    expect((await post({ name: "trust", text: "always" })).status).toBe(204);
    expect(submitted.map(({ item, source }) => [item.payload.text, source])).toEqual([["/trust always", "extension"]]);
    expect(toasts).toEqual([]);
  });
});

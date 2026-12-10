import { expect, test } from "bun:test";
import type { RpcExtensionUIRequest, RpcExtensionUIResponse } from "@earendil-works/pi-coding-agent";
import { EventBus } from "../events";
import { createFormRoutes } from "../routes/form";
import { createExtensionUI } from "./extension-ui";

// Captured from Pi 1.7 RPC using ctx.ui in the scratch extension. Only request IDs are shortened.
const recorded = {
  select: { type: "extension_ui_request", id: "select", method: "select", title: "Choose a demo color", options: ["Blue", "Green"] },
  confirm: { type: "extension_ui_request", id: "confirm", method: "confirm", title: "Use that color?", message: "Confirm your Green selection." },
  input: { type: "extension_ui_request", id: "input", method: "input", title: "Enter a demo note", placeholder: "A short note", timeout: 5000 },
  editor: { type: "extension_ui_request", id: "editor", method: "editor", title: "Edit a demo note", prefill: "First line\nSecond line" },
  notify: { type: "extension_ui_request", id: "notify", method: "notify", message: "Pi received Green; confirmed=true", notifyType: "info" },
} satisfies Record<string, RpcExtensionUIRequest>;

function recordDialogResponses() {
  const responses: RpcExtensionUIResponse[] = [];
  const exit = Promise.withResolvers<undefined>();
  const rpc = {
    exited: exit.promise,
    async sendExtensionUIResponse(response: RpcExtensionUIResponse) { responses.push(response); },
  };
  return { rpc, responses, exit };
}

test("Rune can reload, answer or dismiss a Pi form, but not settle it twice or from another session", async () => {
  const events = new EventBus();
  const reader = events.stream().body?.getReader();
  if (!reader) throw new Error("Event stream has no body");
  const extensionUI = createExtensionUI(events);
  const { rpc, responses } = recordDialogResponses();
  const routes = createFormRoutes(extensionUI);
  const decoder = new TextDecoder();
  const nextEvent = async (): Promise<unknown> => JSON.parse(decoder.decode((await reader.read()).value).slice(6));
  const writeForm = (sessionID: string, id: string, answer?: unknown) => {
    const request = new Request(`http://localhost/api/session/${sessionID}/form/${id}${answer === undefined ? "" : "/reply"}`, {
      method: answer === undefined ? "DELETE" : "POST", body: answer === undefined ? undefined : JSON.stringify({ answer }),
    });
    const route = routes.find(({ method, pattern }) => method === request.method && pattern.test(request.url));
    if (!route) throw new Error("Form write route did not match");
    return route.handle(request);
  };

  try {
    expect(await nextEvent()).toMatchObject({ type: "server.connected" });
    extensionUI.onExtensionUIRequest("ses_demo", rpc, recorded.select, { directory: "/demo" });
    const [form] = extensionUI.pendingForms("ses_demo");
    expect(form).toMatchObject({ id: "frm_select", fields: [{ type: "string", options: [{ value: "Blue" }, { value: "Green" }] }] });
    expect(await nextEvent()).toMatchObject({ type: "form.created", location: { directory: "/demo" }, data: { form } });
    expect((await writeForm("ses_other", "frm_select", { answer: "Green" })).status).toBe(404);
    expect((await writeForm("ses_demo", "frm_select", { answer: "Red" })).status).toBe(400);
    expect((await writeForm("ses_demo", "frm_select", { answer: "Green" })).status).toBe(204);
    expect(await nextEvent()).toMatchObject({ type: "form.replied", data: { id: "frm_select", sessionID: "ses_demo", answer: { answer: "Green" } } });
    expect((await writeForm("ses_demo", "frm_select")).status).toBe(404);

    extensionUI.onExtensionUIRequest("ses_demo", rpc, recorded.confirm);
    expect(await nextEvent()).toMatchObject({ type: "form.created", data: { form: { fields: [{ type: "boolean" }] } } });
    expect((await writeForm("ses_demo", "frm_confirm", { answer: false })).status).toBe(204);
    expect(await nextEvent()).toMatchObject({ type: "form.replied", data: { answer: { answer: false } } });

    extensionUI.onExtensionUIRequest("ses_demo", rpc, recorded.editor);
    expect(await nextEvent()).toMatchObject({ type: "form.created", data: { form: { fields: [{ default: "First line\nSecond line" }] } } });
    expect((await writeForm("ses_demo", "frm_editor")).status).toBe(204);
    expect(await nextEvent()).toMatchObject({ type: "form.cancelled", data: { id: "frm_editor" } });
    extensionUI.onExtensionUIRequest("ses_demo", rpc, recorded.notify);
    expect(await nextEvent()).toMatchObject({ type: "tui.toast.show", data: { message: recorded.notify.message, variant: "info" } });
    expect(extensionUI.pendingForms("ses_demo")).toEqual([]);
    expect(responses).toEqual([
      { type: "extension_ui_response", id: "select", value: "Green" },
      { type: "extension_ui_response", id: "confirm", confirmed: false },
      { type: "extension_ui_response", id: "editor", cancelled: true },
    ]);
  } finally {
    await reader.cancel();
  }
});

test("Interruption, timeout and process exit each retire their pending forms only once", async () => {
  const extensionUI = createExtensionUI(new EventBus());
  const interrupted = recordDialogResponses();
  const exited = recordDialogResponses();
  const timedOut = recordDialogResponses();
  extensionUI.onExtensionUIRequest("ses_demo", interrupted.rpc, recorded.select);
  extensionUI.onExtensionUIRequest("ses_other", exited.rpc, recorded.confirm);
  extensionUI.onExtensionUIRequest("ses_third", timedOut.rpc, { ...recorded.input, timeout: 1 });
  extensionUI.cancelSessionForms("ses_demo");
  exited.exit.resolve(undefined);
  await exited.rpc.exited;
  await Bun.sleep(10);
  for (const [dialog, peer, sessionID] of [
    [recorded.select, interrupted, "ses_demo"], [recorded.confirm, exited, "ses_other"], [recorded.input, timedOut, "ses_third"],
  ] as const) {
    expect(extensionUI.cancelForm(sessionID, `frm_${dialog.id}`)).toBe("not-found");
    expect(peer.responses).toEqual([{ type: "extension_ui_response", id: dialog.id, cancelled: true }]);
  }
});

test("Editor text, widgets and titles go to the extension event seam, never to a form", () => {
  const forwarded: RpcExtensionUIRequest[] = [];
  const extensionUI = createExtensionUI(new EventBus(), (_sessionID, request) => void forwarded.push(request));
  const { rpc } = recordDialogResponses();
  const editor = { type: "extension_ui_request", id: "set", method: "set_editor_text", text: "draft from an extension" } satisfies RpcExtensionUIRequest;
  extensionUI.onExtensionUIRequest("ses_demo", rpc, editor);
  expect(forwarded).toEqual([editor]);
  expect(extensionUI.pendingForms("ses_demo")).toEqual([]);
});

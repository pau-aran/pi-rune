import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PiProcessError, PiRpc, PiRpcCommandError } from "./rpc";
import type { RpcExtensionUIRequest } from "@earendil-works/pi-coding-agent";

// Capture rejections directly; Bun 1.4.5 on Windows can hang `expect(p).rejects` on pending child-process pipe promises.
function captureRejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(() => undefined, (error: unknown) => error);
}

test("real Pi correlates out-of-order responses and exchanges extension UI records using LF framing", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "daisy-bloom-rpc-"));
  const extension = join(cwd, "dialog.ts");
  await writeFile(extension, `import { writeFile } from "node:fs/promises";
  export default (pi) => {
    pi.on("session_shutdown", async () => { await writeFile("shutdown.txt", "disposed"); });
    pi.registerCommand("dialog", { handler: async (_, ctx) => {
      const answer = await ctx.ui.input("Unicode\\u2028line\\u2029separator");
      pi.setSessionName(answer);
    }});
  };`);
  const client = PiRpc.spawn({ cwd, args: ["--offline", "--agent-dir", join(cwd, "agent"), "--session-dir", cwd, "--session-id", "ses_rpc", "--no-extensions", "-e", extension] });
  try {
    expect((await client.ready).sessionId).toBe("ses_rpc");
    const dialog = Promise.withResolvers<Extract<RpcExtensionUIRequest, { method: "input" }>>();
    client.onEvent((event) => {
      if (event.type === "extension_ui_request" && event.method === "input") dialog.resolve(event);
    });
    const prompt = client.request({ type: "prompt", message: "/dialog" });
    void prompt.catch(dialog.reject);
    const { id, title } = await dialog.promise;
    expect(title).toBe("Unicode\u2028line\u2029separator");
    const [state, commands] = await Promise.all([
      client.request({ type: "get_state" }), client.request({ type: "get_commands" }),
    ]);
    expect(state.data.sessionId).toBe("ses_rpc");
    expect(commands.data.commands.map(({ name }) => name)).toContain("dialog");
    await client.sendExtensionUIResponse({ type: "extension_ui_response", id, value: "Résumé\u2028日本語" });
    expect((await prompt).data.disposition).toBe("handled");
    expect((await client.request({ type: "get_state" })).data.sessionName).toBe("Résumé\u2028日本語");
    expect(await captureRejection(client.request({ type: "set_model", provider: "missing", modelId: "missing" })))
      .toBeInstanceOf(PiRpcCommandError);
    expect(await client.close()).toBeUndefined();
    expect(await readFile(join(cwd, "shutdown.txt"), "utf8")).toBe("disposed");
  } finally {
    await client.close();
    await rm(cwd, { recursive: true, force: true });
  }
}, 15_000);

test("real Pi startup failure includes the CLI's stderr", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "daisy-bloom-rpc-"));
  const client = PiRpc.spawn({ cwd, args: ["--offline", "--agent-dir", join(cwd, "agent"), "--session-dir", cwd, "--session-id", "invalid/id"] });
  try {
    expect(await captureRejection(client.ready)).toBeInstanceOf(PiProcessError);
    expect(await client.exited).toMatchObject({ phase: "startup", code: 1, stderr: expect.stringContaining("Session id must") });
  } finally {
    await client.close();
    await rm(cwd, { recursive: true, force: true });
  }
}, 15_000);

test("unexpected exit of real Pi rejects outstanding requests with captured stderr", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "daisy-bloom-rpc-"));
  const extension = join(cwd, "exit.ts");
  await writeFile(extension, `export default (pi) => {
    pi.registerCommand("exit-now", { handler: () => {
      return new Promise(() => process.stderr.write("unexpected exit test", () => process.exit(17)));
    }});
  };`);
  const client = PiRpc.spawn({ cwd, args: ["--offline", "--agent-dir", join(cwd, "agent"), "--session-dir", cwd, "--no-extensions", "-e", extension] });
  try {
    await client.ready;
    const pending = client.request({ type: "prompt", message: "/exit-now" });
    const rejection = await captureRejection(pending);
    expect(rejection).toBeInstanceOf(PiProcessError);
    const exit = await client.exited;
    expect(exit).toMatchObject({ phase: "exit", code: 17, stderr: expect.stringContaining("unexpected exit test") });
    expect(rejection).toBe(exit);
  } finally {
    await client.close();
    await rm(cwd, { recursive: true, force: true });
  }
}, 15_000);

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../events";
import { PersistentPtyManager, type PtySocketData } from "./pty";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function encodeFrame(cols: number, rows: number, input?: string): Uint8Array {
  const payload = input ? new TextEncoder().encode(input) : new Uint8Array(0);
  const out = new Uint8Array(5 + payload.length);
  out[0] = input !== undefined ? 1 : 0;
  out[1] = (cols >> 8) & 0xff;
  out[2] = cols & 0xff;
  out[3] = (rows >> 8) & 0xff;
  out[4] = rows & 0xff;
  out.set(payload, 5);
  return out;
}

describe("PersistentPtyManager", () => {
  test("creates a PTY, streams framed WebSocket input/output, resizes, renames, and deletes", async () => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "daisy-bloom-pty-")));
    cleanups.push(() => rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

    const bus = new EventBus();
    const manager = new PersistentPtyManager(bus);
    cleanups.push(() => manager.closeAll());

    const server = Bun.serve<PtySocketData>({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request, srv) {
        const url = new URL(request.url);
        const match = url.pathname.match(/^\/connect\/([^/]+)$/);
        if (!match) return new Response("not found", { status: 404 });
        const ptyID = match[1]!;
        if (!manager.consumeTicket(ptyID, url.searchParams.get("ticket"))) {
          return new Response("unauthorized", { status: 401 });
        }
        const ok = srv.upgrade(request, {
          data: {
            ptyID,
            attachmentID: url.searchParams.get("attachment_id") || "test-client",
            cursor: Number(url.searchParams.get("cursor") || "0"),
            observer: url.searchParams.get("role") === "observer",
            takeover: url.searchParams.get("takeover") === "true",
          },
        });
        return ok ? undefined : new Response("upgrade failed", { status: 400 });
      },
      websocket: manager.websocket,
    });
    cleanups.push(() => server.stop(true));

    const info = await manager.create("ses_test1", {
      title: "Terminal 1",
      args: [],
      env: {},
      cwd,
      size: { cols: 80, rows: 24 },
    });
    expect(info.id).toMatch(/^pty_persistent_/);
    expect(info).toMatchObject({
      sessionID: "ses_test1",
      title: "Terminal 1",
      cwd,
      status: "running",
      size: { cols: 80, rows: 24 },
    });
    expect(manager.listForSession("ses_test1")).toHaveLength(1);

    const token = manager.createConnectToken(info.id);
    expect(token).toBeDefined();
    expect(typeof token?.ticket).toBe("string");
    expect(token?.expires_in).toBe(60);

    const wsUrl = `ws://127.0.0.1:${server.port}/connect/${info.id}?ticket=${token!.ticket}&cursor=0&attachment_id=rune-test&takeover=true&input_protocol=1`;
    const ws = new WebSocket(wsUrl);
    ws.binaryType = "arraybuffer";
    cleanups.push(() => ws.close());

    const jsonFrames: Array<Record<string, unknown>> = [];
    let outputText = "";
    const decoder = new TextDecoder();
    ws.addEventListener("message", (event) => {
      if (typeof event.data === "string") {
        jsonFrames.push(JSON.parse(event.data));
      } else if (event.data instanceof ArrayBuffer) {
        outputText += decoder.decode(new Uint8Array(event.data), { stream: true });
      }
    });

    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", () => reject(new Error("WebSocket failed")));
    });

    const waitUntil = async (predicate: () => boolean, timeoutMs = 3000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline && !predicate()) await Bun.sleep(20);
      expect(predicate()).toBe(true);
    };

    await waitUntil(() => jsonFrames.some((f) => f.type === "replay_complete"));
    expect(jsonFrames[0]).toMatchObject({ type: "attached", inputProtocol: 1, role: "controller" });

    // Resize + send command
    ws.send(encodeFrame(100, 30));
    await waitUntil(() => jsonFrames.some((f) => f.type === "resized" && f.cols === 100 && f.rows === 30));

    ws.send(encodeFrame(100, 30, "echo DAISY_BLOOM_PTY_OK\n"));
    await waitUntil(() => outputText.includes("DAISY_BLOOM_PTY_OK"));

    const snap = manager.snapshot(info.id);
    expect(snap?.text).toContain("DAISY_BLOOM_PTY_OK");
    expect(snap?.info.output.tail).toBeGreaterThan(0);

    // Rename
    const renamed = manager.update(info.id, { title: "Build shell" });
    expect(renamed).toMatchObject({ title: "Build shell", userTitle: "Build shell" });
    await waitUntil(() => jsonFrames.some((f) => f.type === "title_changed" && f.title === "Build shell"));

    // Ticket cannot be reused
    expect(manager.consumeTicket(info.id, token!.ticket)).toBe(false);

    // Delete removes PTY
    expect(manager.remove(info.id)).toBe(true);
    expect(manager.get(info.id)).toBeUndefined();
    expect(manager.listForSession("ses_test1")).toEqual([]);
  }, 15_000);
});

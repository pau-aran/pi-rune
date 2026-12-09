import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { paths } from "../opencode-api";
import { newBridgeMessageId, type BridgeRuntime } from "../runtime";
import { bindSessionRoutes, invalidSessionRequest, isObject, sessionBusy } from "./session";
import type { Route } from "./workspace";

/** Session operations used by Daisy Bloom's built-in slash commands. */
export function createSessionSlashRoutes(runtime: BridgeRuntime): Route[] {
  const sessionRoute = bindSessionRoutes(runtime);
  return [
    sessionRoute("POST", "/compact", async (session, request) => {
      const body: unknown = await request.json().catch(() => undefined);
      if (!isObject(body)) return invalidSessionRequest("Expected a compaction request object");
      const { id, delivery, instructions, customInstructions } = body;
      if (id != null && (typeof id !== "string" || !/^msg_[A-Za-z0-9_-]+$/.test(id))) {
        return invalidSessionRequest("Invalid compaction message ID");
      }
      if (delivery != null && delivery !== "queue" && delivery !== "steer") {
        return invalidSessionRequest("Compaction delivery must be queue or steer");
      }
      if ((instructions != null && typeof instructions !== "string") || (customInstructions != null && typeof customInstructions !== "string")) {
        return invalidSessionRequest("Compaction instructions must be a string");
      }
      const created = Date.now();
      const response: paths["/api/session/{sessionID}/compact"]["post"]["responses"][200]["content"]["application/json"] = {
        data: {
          id: id ?? newBridgeMessageId(created), sessionID: session.info.id, time: { created },
          type: "compaction", payload: {}, delivery: delivery ?? "steer",
        },
      };
      const operation = runtime.compactSession(session, response.data, customInstructions ?? instructions ?? undefined);
      return operation ? Response.json(response) : sessionBusy();
    }),
    sessionRoute("POST", "/shell", async (session, request, _url, _messageID, server) => {
      const body: unknown = await request.json().catch(() => undefined);
      if (!isObject(body) || typeof body.command !== "string" || !body.command.trim()) {
        return invalidSessionRequest("Shell command must not be empty");
      }
      if (body.id != null && (typeof body.id !== "string" || !/^msg_[A-Za-z0-9_-]+$/.test(body.id))) {
        return invalidSessionRequest("Invalid shell message ID");
      }
      server.timeout(request, 0);
      const operation = runtime.runSessionShell(session, body.command, body.id ?? undefined);
      if (!operation) return invalidSessionRequest("Shell command requires an idle session");
      await operation;
      return new Response(null, { status: 204 });
    }),
    sessionRoute("POST", "/move", async (session, request) => {
      const body: unknown = await request.json().catch(() => undefined);
      if (!isObject(body) || typeof body.directory !== "string" || !isAbsolute(body.directory)) {
        return invalidSessionRequest("Move destination must be an absolute directory");
      }
      if (body.delivery != null && body.delivery !== "steer" && body.delivery !== "queue") {
        return invalidSessionRequest("Move delivery must be queue or steer");
      }
      const destination = await stat(body.directory).catch(() => undefined);
      if (!destination?.isDirectory()) return invalidSessionRequest("Move destination does not exist as a directory");
      const result = await runtime.moveSession(session, body.directory);
      return result === "busy" ? sessionBusy() : new Response(null, { status: 204 });
    }),
    sessionRoute("POST", "/generate", async (session, request, _url, _messageID, server) => {
      const body: unknown = await request.json().catch(() => undefined);
      if (!isObject(body) || typeof body.prompt !== "string" || !body.prompt.trim()) {
        return invalidSessionRequest("Generation prompt must not be empty");
      }
      server.timeout(request, 0);
      const data = await runtime.generateSessionText(session, body.prompt, request.signal);
      type GenerateResponse = paths["/api/session/{sessionID}/generate"]["post"]["responses"];
      if (!data) {
        const error: GenerateResponse[503]["content"]["application/json"] = {
          _tag: "ServiceUnavailableError", message: "Pi could not generate a session answer",
        };
        return Response.json(error, { status: 503 });
      }
      return Response.json({ data } satisfies GenerateResponse[200]["content"]["application/json"]);
    }),
  ];
}

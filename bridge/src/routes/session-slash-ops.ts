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
  ];
}

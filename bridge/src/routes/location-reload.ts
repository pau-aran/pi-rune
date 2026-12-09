import { isAbsolute, resolve } from "node:path";
import type { CatalogStore } from "../catalog/store";
import type { EventBus } from "../events";
import type { paths } from "../opencode-api";
import type { PiProcessPool } from "../pi/pool";
import type { CatalogRoute } from "./catalog";

/** Announce catalog and config changes after their cached state has been invalidated. */
export function publishCatalogRefresh(events: EventBus, directory?: string): void {
  const location = directory === undefined ? undefined : { directory };
  for (const type of [
    "integration.updated", "provider.updated", "model.updated", "agent.updated",
    "command.updated", "skill.updated", "config.updated", "plugin.updated",
  ]) {
    events.publish(type, {}, undefined, location);
  }
}

/** Reload Pi resources now for idle sessions, or after the current work for busy sessions. */
export function createLocationReloadRoute(catalog: CatalogStore, pool: PiProcessPool, events: EventBus): CatalogRoute {
  return {
    method: "POST",
    pattern: new URLPattern({ pathname: "/api/location/reload" }),
    handle: async (request) => {
      const requested = new URL(request.url).searchParams.get("location[directory]");
      if (requested !== null && !isAbsolute(requested)) {
        const body: paths["/api/location/reload"]["post"]["responses"][400]["content"]["application/json"] = {
          _tag: "InvalidRequestError", message: "Reload directory must be absolute",
        };
        return Response.json(body, { status: 400 });
      }
      // packages/app/src/composer/commands.tsx: bare /reload refreshes every loaded location.
      const directory = requested === null ? undefined : resolve(requested);
      await pool.retireWorkers(directory);
      catalog.invalidate(directory);
      publishCatalogRefresh(events, directory);
      return new Response(null, { status: 204 });
    },
  };
}

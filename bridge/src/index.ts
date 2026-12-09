import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { runConnectionsCli, runSessionCli } from "./cli";
import { daisyBloomDirectory } from "./daisy-bloom-directory";
import { DAISY_BLOOM_SKILL_MARKDOWN } from "./pi/rune-env";
import { startBridgeServer } from "./server";
import { registerBridgeService } from "./service-registration";

declare const __DAISY_BLOOM_BRIDGE_VERSION__: string | undefined;

const BRIDGE_VERSION =
  typeof __DAISY_BLOOM_BRIDGE_VERSION__ === "string" && __DAISY_BLOOM_BRIDGE_VERSION__.length > 0
    ? __DAISY_BLOOM_BRIDGE_VERSION__
    : "local";

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const version = process.env.OPENCODE_VERSION || BRIDGE_VERSION;
  if (command === "--version" && args.length === 0) {
    console.log(version);
    return;
  }
  if (command === "--skill" && args.length === 0) {
    process.stdout.write(DAISY_BLOOM_SKILL_MARKDOWN);
    return;
  }
  if (command === "--help" || command === "-h" || command === "help") {
    console.log(USAGE);
    return;
  }
  if (command === "session") {
    process.exitCode = await runSessionCli(args);
    return;
  }
  if (command === "connections") {
    process.exitCode = await runConnectionsCli(args);
    return;
  }
  if (command !== "serve") return usage();
  await serveBridge(args, version);
}

async function serveBridge(args: string[], version: string) {
  const values = parseServeArgs(args);
  if (!values) return usage();
  const { service, hostname, port, serviceFile: serviceFileFlag } = values;
  const password = service
    ? randomBytes(32).toString("base64url")
    : process.env.OPENCODE_SERVER_PASSWORD || undefined;
  const state = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  const stateDirectory = daisyBloomDirectory(process.env.RUNE_DIRS_ROOT || state);
  const server = startBridgeServer({ hostname, port, version, password, stateDirectory });
  let unregister: (() => Promise<void>) | undefined;
  const stop = async () => {
    await server.close();
    await unregister?.();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  if (!service || password === undefined) {
    console.error(`daisy-bloom listening at ${server.url.origin}`);
    return;
  }

  const filename = process.env.OPENCODE_DESKTOP_SERVER_CHANNEL === "local" ? "service-local.json" : "service.json";
  const serviceFile = serviceFileFlag || join(state, "opencode", filename);
  const result = await registerBridgeService(serviceFile, {
    id: randomBytes(8).toString("hex"),
    version,
    url: server.url.origin,
    pid: process.pid,
    password,
  });
  if (result.type === "registration-failed") {
    await server.close();
    console.error("daisy-bloom could not register the managed service:", result.cause);
    process.exitCode = 1;
    return;
  }

  server.setServiceFile(serviceFile);
  unregister = result.unregister;
}

function parseServeArgs(args: string[]) {
  try {
    const { values } = parseArgs({ args, options: {
      service: { type: "boolean", default: false },
      hostname: { type: "string", default: "127.0.0.1" },
      port: { type: "string", default: "0" },
      "service-file": { type: "string" },
    } });
    const port = Number(values.port);
    if (values.hostname && /^\d+$/.test(values.port) && port <= 65535) {
      return { service: values.service, hostname: values.hostname, port, serviceFile: values["service-file"] };
    }
  } catch {
    return undefined;
  }
}

const USAGE = [
  "Usage: daisy-bloom <command>",
  "",
  "Commands:",
  "  serve [--service [--service-file F]] [--hostname H] [--port P]",
  "  session <list|get|new|prompt|wait|read|stop|open> [options]",
  "  connections <list|test|inspect|pull|push> [options]",
  "  --skill      Print the bundled Daisy Bloom agent skill",
  "  --version    Print the bridge version",
].join("\n");

function usage() {
  console.error(USAGE);
  process.exitCode = 1;
}

await main();

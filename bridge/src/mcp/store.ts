// The bridge's own MCP credential file, kept apart from Pi's `auth.json`:
// `<config>/daisy-bloom/mcp-credentials.json`, mode 0600 (docs/mcp-catalog.md).

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { daisyBloomDirectory } from "../daisy-bloom-directory";

/** OAuth tokens and where to refresh them. */
export type McpTokens = {
  access: string;
  refresh?: string;
  /** Epoch ms; absent when the server did not say. */
  expires?: number;
  tokenUrl: string;
  clientId: string;
};

/** One catalog server's stored sign-in and switch. */
export type McpCredential = {
  method: "oauth" | "key" | "external";
  /** Account host, project or workspace host the app shows as "connected to …". */
  label: string;
  /** The MCP endpoint. */
  url: string;
  enabled: boolean;
  /** BigQuery's billing project (`x-goog-user-project`). */
  project?: string;
  tokens?: McpTokens;
  /** A programmatic or personal access token. */
  key?: string;
};

export type McpCredentials = Record<string, McpCredential>;

/** The platform's per-user config directory, as Daisy Bloom's other config uses it. */
export function configDirectory(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string {
  if (env.XDG_CONFIG_HOME) return env.XDG_CONFIG_HOME;
  if (platform === "win32") return env.APPDATA ?? join(homedir(), "AppData", "Roaming");
  if (platform === "darwin") return join(homedir(), "Library", "Application Support");
  return join(homedir(), ".config");
}

export function credentialFile(env: NodeJS.ProcessEnv = process.env): string {
  return join(daisyBloomDirectory(configDirectory(env)), "mcp-credentials.json");
}

/** Read the file; a missing or unreadable file holds nothing. */
export function readCredentials(file: string): McpCredentials {
  if (!existsSync(file)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as McpCredentials : {};
  } catch {
    return {};
  }
}

/** Replace the file atomically, readable by the user only; an empty set removes it. */
export function writeCredentials(file: string, credentials: McpCredentials): void {
  if (Object.keys(credentials).length === 0) {
    rmSync(file, { force: true });
    return;
  }
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(credentials, null, 2), { mode: 0o600 });
  if (process.platform !== "win32") chmodSync(temp, 0o600);
  renameSync(temp, file);
}

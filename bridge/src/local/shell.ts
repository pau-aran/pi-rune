import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { access } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import type { components } from "../opencode-api";

export type ConfigShellOption = components["schemas"]["ConfigShell.Option"];

/** Git Bash executable offered by the Windows terminal shell picker. */
export const WINDOWS_GIT_BASH_PATH = "C:\\Program Files\\Git\\bin\\bash.exe";

/** Persisted Terminal setting shared by the bridge and its Pi host extension. */
export const TERMINAL_SHELL_PREFERENCE_FILE = "shell.json";

/** Detect available shells on the current platform for `/api/config/shell`. */
export async function detectAvailableShells(): Promise<ConfigShellOption[]> {
  if (process.platform === "win32") return detectWindowsShells();
  return detectPosixShells();
}

/**
 * The terminal shell picked in Settings (`PATCH /api/experimental/config`, served back in
 * `GET /api/config`), kept in `<stateDirectory>/shell.json`. In memory only without a state folder.
 */
export class ShellPreference {
  private value: string | undefined;
  private readonly file: string | undefined;

  constructor(stateDirectory?: string) {
    this.file = stateDirectory ? join(stateDirectory, TERMINAL_SHELL_PREFERENCE_FILE) : undefined;
    if (!this.file) return;
    try {
      const shell = (JSON.parse(readFileSync(this.file, "utf8")) as { shell?: unknown }).shell;
      if (typeof shell === "string" && shell.trim()) this.value = shell.trim();
    } catch {
      // No choice saved yet, or an unreadable file: Auto.
    }
  }

  get(): string | undefined {
    return this.value;
  }

  /** Saves `shell`, or Auto for `null` or a blank name. */
  set(shell: string | null): void {
    this.value = shell?.trim() || undefined;
    if (!this.file) return;
    if (this.value === undefined) {
      rmSync(this.file, { force: true });
      return;
    }
    mkdirSync(join(this.file, ".."), { recursive: true, mode: 0o700 });
    writeFileSync(this.file, JSON.stringify({ shell: this.value }));
  }
}

/**
 * Return the shell executable for spawning interactive terminals: `preferred` (a listed shell's
 * name or path, as Settings sends it, or another absolute path) when it exists, else the platform's.
 */
export async function defaultShellCommand(preferred?: string): Promise<string> {
  if (preferred) {
    const wanted = preferred.toLowerCase();
    const listed = (await detectAvailableShells()).find(
      (s) => s.path.toLowerCase() === wanted || s.name?.toLowerCase() === wanted,
    );
    if (listed) return listed.path;
    if (isAbsolute(preferred) && (await exists(preferred))) return preferred;
  }
  if (process.platform === "win32") {
    const detected = await detectWindowsShells();
    return detected[0]?.path ?? process.env.COMSPEC ?? "cmd.exe";
  }
  const envShell = process.env.SHELL;
  if (envShell && (await exists(envShell))) return envShell;
  for (const candidate of ["/bin/zsh", "/bin/bash", "/bin/sh"]) {
    if (await exists(candidate)) return candidate;
  }
  return "/bin/sh";
}

async function detectPosixShells(): Promise<ConfigShellOption[]> {
  const candidates: Array<{ path: string; name?: string }> = [];
  if (process.env.SHELL) candidates.push({ path: process.env.SHELL });
  candidates.push(
    { path: "/bin/zsh", name: "zsh" },
    { path: "/usr/bin/zsh", name: "zsh" },
    { path: "/bin/bash", name: "bash" },
    { path: "/usr/bin/bash", name: "bash" },
    { path: "/usr/bin/fish", name: "fish" },
    { path: "/bin/sh", name: "sh" },
  );

  const seen = new Set<string>();
  const out: ConfigShellOption[] = [];
  for (const item of candidates) {
    if (seen.has(item.path)) continue;
    seen.add(item.path);
    if (!(await exists(item.path))) continue;
    out.push({ path: item.path, name: item.name ?? basename(item.path), acceptable: true });
  }
  return out;
}

async function detectWindowsShells(): Promise<ConfigShellOption[]> {
  const candidates: Array<{ path: string; name: string }> = [
    { path: "C:\\Program Files\\PowerShell\\7\\pwsh.exe", name: "PowerShell 7" },
    { path: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", name: "Windows PowerShell" },
    { path: WINDOWS_GIT_BASH_PATH, name: "Git Bash" },
    { path: process.env.COMSPEC ?? "C:\\Windows\\System32\\cmd.exe", name: "Command Prompt" },
  ];
  const out: ConfigShellOption[] = [];
  for (const item of candidates) {
    if (await exists(item.path)) out.push({ path: item.path, name: item.name, acceptable: true });
  }
  return out;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

import { existsSync, readFileSync } from "node:fs";
import { readdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

// Pi's standalone builds (`pi-<os>-<arch>.tar.gz` / `.zip`, with `SHA256SUMS`) on its GitHub releases.
const RELEASES = "https://github.com/earendil-works/pi/releases";
const EXE = process.platform === "win32" ? "pi.exe" : "pi";

/** A Pi the bridge downloaded: `<state>/pi/<version>/pi[.exe]`, the active one named in `<state>/pi/current`. */
type PiCopy = { version: string; bin: string };

/** The bridge's own copy of Pi, kept at the latest release for users who have no Pi of their own. */
export type PiDownloadState =
  | { type: "off" }
  | { type: "checking"; copy?: PiCopy }
  | { type: "downloading"; version: string; copy?: PiCopy }
  | { type: "ready"; copy: PiCopy }
  | { type: "failed"; message: string; copy?: PiCopy };

export type PiDownloadEvent =
  | { type: "start"; copy?: PiCopy }
  | { type: "latest"; version: string }
  | { type: "downloaded"; copy: PiCopy }
  | { type: "error"; message: string };

export type PiDownloadEffect =
  | { type: "check-latest" }
  | { type: "download"; version: string }
  | { type: "announce" };

/** Advance the download; returns the next state and the effects for the caller to run. */
export function stepPiDownload(state: PiDownloadState, event: PiDownloadEvent): { state: PiDownloadState; effects: PiDownloadEffect[] } {
  switch (event.type) {
    case "start":
      if (state.type !== "off") return { state, effects: [] };
      return { state: { type: "checking", copy: event.copy }, effects: [{ type: "check-latest" }] };
    case "latest":
      if (state.type !== "checking") return { state, effects: [] };
      if (state.copy?.version === event.version) return { state: { type: "ready", copy: state.copy }, effects: [] };
      return {
        state: { type: "downloading", version: event.version, copy: state.copy },
        effects: [{ type: "download", version: event.version }],
      };
    case "downloaded":
      if (state.type !== "downloading") return { state, effects: [] };
      return { state: { type: "ready", copy: event.copy }, effects: [{ type: "announce" }] };
    case "error":
      if (state.type !== "checking" && state.type !== "downloading") return { state, effects: [] };
      return { state: { type: "failed", message: event.message, copy: state.copy }, effects: [] };
  }
}

let state: PiDownloadState = { type: "off" };

/** The `pi` to run: `DAISY_BLOOM_PI_BIN`, the user's own Pi, else the copy the bridge downloaded. */
export function piBin(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.DAISY_BLOOM_PI_BIN ?? env.PI_RUNE_PI_BIN;
  if (override) return override;
  const own = ownPi(env);
  if (own) return own;
  return state.type === "off" ? "pi" : state.copy?.bin ?? "pi";
}

/** Why no Pi can run yet while the bridge fetches its own copy; `undefined` once one can. */
export function piMissingMessage(): string | undefined {
  if (state.type === "off" || state.copy) return undefined;
  if (state.type === "failed") return `Pi is not installed and could not be downloaded (${state.message}). Install it from https://pi.dev.`;
  return "Pi is being downloaded. It is ready in a moment.";
}

/** Without a Pi of the user's own, use the downloaded copy and bring it to Pi's latest release; `onAvailable` runs once a new copy is in place. */
export function startPiDownload(stateDirectory: string, onAvailable: () => void): void {
  const override = process.env.DAISY_BLOOM_PI_BIN ?? process.env.PI_RUNE_PI_BIN;
  if (override || ownPi(process.env)) return;
  const root = join(stateDirectory, "pi");

  function dispatch(event: PiDownloadEvent) {
    const next = stepPiDownload(state, event);
    state = next.state;
    for (const effect of next.effects) {
      if (effect.type === "check-latest") void latestVersion().then(
        (version) => dispatch({ type: "latest", version }),
        (error) => dispatch({ type: "error", message: errorText(error) }),
      );
      if (effect.type === "download") void download(root, effect.version).then(
        (copy) => dispatch({ type: "downloaded", copy }),
        (error) => dispatch({ type: "error", message: errorText(error) }),
      );
      if (effect.type === "announce") onAvailable();
    }
  }

  dispatch({ type: "start", copy: currentCopy(root) });
}

// The Pi on PATH, or where Pi's installers put it when the app's PATH predates the install.
function ownPi(env: NodeJS.ProcessEnv): string | undefined {
  if (Bun.which("pi", { PATH: env.PATH ?? env.Path ?? "" })) return "pi";
  const windows = process.platform === "win32";
  // `resolvePiCommand` finds and unwraps the npm shim itself.
  if (windows && env.APPDATA && existsSync(join(env.APPDATA, "npm", "pi.cmd"))) return "pi";
  const managed = join(homedir(), ".pi", "agent", "bin", windows ? "pi.cmd" : "pi");
  return existsSync(managed) ? managed : undefined;
}

function currentCopy(root: string): PiCopy | undefined {
  let version: string;
  try { version = readFileSync(join(root, "current"), "utf8").trim(); } catch { return; }
  const bin = join(root, version, EXE);
  return version && existsSync(bin) ? { version, bin } : undefined;
}

// `releases/latest` redirects to `releases/tag/v<version>`.
async function latestVersion(): Promise<string> {
  const response = await fetch(`${RELEASES}/latest`, { redirect: "manual", signal: AbortSignal.timeout(20_000) });
  const tag = /\/tag\/v([^/]+)$/.exec(response.headers.get("location") ?? "")?.[1];
  if (!tag) throw new Error(`no latest Pi release (HTTP ${response.status})`);
  return tag;
}

async function download(root: string, version: string): Promise<PiCopy> {
  const os = { darwin: "darwin", linux: "linux", win32: "windows" }[process.platform as string];
  const arch = { x64: "x64", arm64: "arm64" }[process.arch as string];
  if (!os || !arch) throw new Error(`Pi has no build for ${process.platform}-${process.arch}`);
  const asset = `pi-${os}-${arch}.${os === "windows" ? "zip" : "tar.gz"}`;
  const base = `${RELEASES}/download/v${version}`;

  const sums = await fetchOk(`${base}/SHA256SUMS`, 20_000).then((r) => r.text());
  const expected = sums.split("\n").map((line) => line.trim().split(/\s+/)).find(([, name]) => name === asset)?.[0];
  if (!expected) throw new Error(`${asset} is missing from SHA256SUMS`);
  const bytes = await fetchOk(`${base}/${asset}`, 600_000).then((r) => r.bytes());
  if (new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== expected) throw new Error(`${asset} does not match SHA256SUMS`);

  const scratch = join(root, `.download-${randomBytes(4).toString("hex")}`);
  try {
    await Bun.write(join(scratch, asset), bytes);
    await extract(join(scratch, asset), scratch);
    // The tarballs hold a `pi/` folder; the zips hold its contents.
    const unpacked = os === "windows" ? scratch : join(scratch, "pi");
    await rm(join(unpacked, asset), { force: true });
    const target = join(root, version);
    await rm(target, { recursive: true, force: true });
    await rename(unpacked, target);
    await writeFile(join(root, "current"), version);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  await removeOtherVersions(root, version);
  return { version, bin: join(root, version, EXE) };
}

async function fetchOk(url: string, timeoutMs: number): Promise<Response> {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
  return response;
}

// Windows' own tar.exe (bsdtar) reads zip; a Git for Windows tar earlier on PATH would not.
async function extract(archive: string, into: string): Promise<void> {
  const tar = process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
  const child = Bun.spawn([tar, "-xf", archive, "-C", into], { stdout: "ignore", stderr: "pipe", windowsHide: true });
  const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (exit !== 0) throw new Error(`could not unpack Pi: ${stderr.trim() || `tar exited ${exit}`}`);
}

// Best effort: Windows keeps a version a running Pi still uses, and the next update removes it.
async function removeOtherVersions(root: string, keep: string): Promise<void> {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name !== keep) {
      await rm(join(root, entry.name), { recursive: true, force: true }).catch(() => {});
    }
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

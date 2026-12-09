import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PiRpc, type PiPoolOptions, type PiRpcOptions } from "../pi/index";
import { buildCatalogSnapshot, type CatalogSnapshot } from "./map";
import { parsePiProviderCatalog, type PiProvider } from "./provider/catalog";
import providerProbeSource from "./provider/probe.ts" with { type: "text" };

const DEFAULT_TTL_MS = 60_000;
/** The Pi session ID a catalog probe's spawn options are built for; the probe saves no session. */
export const CATALOG_PROBE_ID = "catalog-probe";

export type CatalogStoreOptions = {
  ttlMs?: number;
  now?: () => number;
  rpc?: Omit<PiRpcOptions, "cwd" | "onEvent">;
  /** The bridge's per-session Pi launch options (`--skill`, bridge extensions), applied to each probe. */
  spawnOptions?: PiPoolOptions["spawnOptions"];
  probe?: (cwd: string) => Promise<CatalogSnapshot>;
};

type CatalogReading = { type: "reading"; load: Promise<CatalogSnapshot> };
type CatalogCached = { type: "cached"; snapshot: CatalogSnapshot; expiresAt: number };
type CatalogEntry = CatalogReading | CatalogCached;
type CatalogEvent = CatalogReading
  | { type: "loaded"; reading: CatalogReading; snapshot: CatalogSnapshot }
  | { type: "failed"; reading: CatalogReading };

/** Spawn a sessionless Pi process to read models, thinking levels, default model, and commands. */
export async function probePiCatalog(
  directory: string,
  rpcOptions?: Omit<PiRpcOptions, "cwd" | "onEvent">,
  spawnOptions?: PiPoolOptions["spawnOptions"],
): Promise<CatalogSnapshot> {
  const cwd = await existingDirectory(directory);
  // Launched as a session's Pi is (`pi/pool.ts`), so the catalog lists the same skills and extension commands.
  const extra = spawnOptions?.(CATALOG_PROBE_ID, cwd);
  const env = extra?.env ? { ...(rpcOptions?.env ?? process.env), ...extra.env } : rpcOptions?.env;
  // Materialize the extension for Pi even when the bridge is a compiled Bun executable.
  const scratch = await mkdtemp(join(tmpdir(), "daisy-bloom-catalog-"));
  const extension = join(scratch, "pi-provider-probe.ts");
  let rpc: PiRpc | undefined;
  let providers: PiProvider[] | undefined;
  let scopedModels: string[] | undefined;
  try {
    // SAFETY: Bun's text import returns source, but TypeScript checks the module's normal export.
    await writeFile(extension, providerProbeSource as unknown as string);
    rpc = PiRpc.spawn({
      ...rpcOptions,
      cwd,
      env,
      args: [...(rpcOptions?.args ?? []), ...(extra?.args ?? []), "--no-session", "--extension", extension],
      onEvent: (event) => {
        if (event.type !== "extension_ui_request" || event.method !== "setWidget") return;
        if (event.widgetKey === "daisy-bloom-provider-catalog") providers = parsePiProviderCatalog(event.widgetLines?.[0]);
        if (event.widgetKey === "daisy-bloom-scoped-models") scopedModels = event.widgetLines;
      },
    });
    const state = await rpc.ready;
    const [modelsRes, levelsRes, commandsRes] = await Promise.all([
      rpc.request({ type: "get_available_models" }),
      rpc.request({ type: "get_available_thinking_levels" }),
      rpc.request({ type: "get_commands" }),
    ]);
    return buildCatalogSnapshot({
      state,
      models: modelsRes.data.models,
      providers,
      thinkingLevels: levelsRes.data.levels,
      scopedModels,
      commands: commandsRes.data.commands,
    });
  } finally {
    await rpc?.close();
    await rm(scratch, { recursive: true, force: true });
  }
}

/** Per-directory cache over sessionless Pi catalog probes with in-flight deduplication and TTL. */
export class CatalogStore {
  #ttlMs: number;
  #now: () => number;
  #probe: (cwd: string) => Promise<CatalogSnapshot>;
  #entries = new Map<string, CatalogEntry>();

  constructor(options: CatalogStoreOptions = {}) {
    this.#ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.#now = options.now ?? Date.now;
    this.#probe = options.probe ?? ((cwd) => probePiCatalog(cwd, options.rpc, options.spawnOptions));
  }

  /** Return the cached catalog for `directory`, probing Pi once if missing or expired. */
  get(directory = process.cwd()): Promise<CatalogSnapshot> {
    const key = resolve(directory);
    const entry = this.#entries.get(key);
    if (entry?.type === "reading") return entry.load;
    if (entry?.type === "cached" && this.#now() < entry.expiresAt) return Promise.resolve(entry.snapshot);

    const load = this.#probe(key).then((snapshot) => {
      this.#step(key, { type: "loaded", reading, snapshot });
      return snapshot;
    }, (error: unknown) => {
      this.#step(key, { type: "failed", reading });
      throw error;
    });
    const reading = { type: "reading", load } as const;
    this.#step(key, reading);
    return load;
  }

  /** Drop cached and in-flight snapshots for one directory or for all directories. */
  invalidate(directory?: string): void {
    if (directory === undefined) this.#entries.clear();
    else this.#entries.delete(resolve(directory));
  }

  #step(key: string, event: CatalogEvent): void {
    if (event.type === "reading") {
      this.#entries.set(key, event);
      return;
    }
    // An older read can complete after a credentials change and a new read began.
    if (this.#entries.get(key) !== event.reading) return;
    if (event.type === "failed") this.#entries.delete(key);
    else this.#entries.set(key, { type: "cached", snapshot: event.snapshot, expiresAt: this.#now() + this.#ttlMs });
  }
}

async function existingDirectory(directory: string): Promise<string> {
  try {
    if ((await stat(directory)).isDirectory()) return directory;
  } catch {
    // Fall back when Rune passes a draft directory that has not been created on disk yet.
  }
  return process.cwd();
}

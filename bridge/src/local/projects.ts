import { Database, SQLiteError } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { EventBus } from "../events";
import type { components } from "../opencode-api";
import { gitCurrentBranch, gitTopLevel, gitWorktreeDirs, resolveRealDirectory, runGit } from "./git";

type Schemas = components["schemas"];
export type ProjectInfo = Schemas["Project"];
export type LocationInfo = Schemas["Location.PublicInfo"];
export type WorktreeDirectory = Schemas["Worktree.Directory"];
export type WorktreeCreateInput = Schemas["Worktree.CreateInput"];
export type WorktreeRemoveInput = Schemas["Worktree.RemoveInput"];

const REQUEST_BUSY_TIMEOUT_MS = 250;

/** A folder Pi has sessions in, with its newest session's activity (Unix ms). */
export type PiHistoryFolder = { cwd: string; lastActivityAt: number };

export interface ProjectPatch {
  canonical?: string;
  name?: string;
  icon?: ProjectInfo["icon"];
  commands?: ProjectInfo["commands"];
  time?: { archived?: number };
}

/** Tracks opened project locations and their git worktrees, emitting SSE updates on changes. */
export class ProjectRegistry {
  private database: Database;
  private seenLocations = new Set<string>();
  private importedFolders = new Set<string>();
  private worktreeBase: string;

  constructor(private events: EventBus, options: { worktreeBase?: string; stateDirectory?: string } = {}) {
    this.worktreeBase = options.worktreeBase ?? join(tmpdir(), "daisy-bloom-worktrees");
    const { stateDirectory } = options;
    if (stateDirectory) mkdirSync(stateDirectory, { recursive: true, mode: 0o700 });
    // packages/core/src/project/sql.ts stores projects by ID in SQLite. Use a bridge-owned
    // file, not OpenCode's opencode.db (packages/cli/src/database-path.ts).
    this.database = new Database(stateDirectory ? join(stateDirectory, "projects.sqlite") : ":memory:", { strict: true });
    // Every bridge on the machine shares this file. packages/core/src/database/database.ts: WAL,
    // synchronous NORMAL and busy_timeout 5000, so readers never wait for a writer. bun:sqlite waits
    // synchronously and blocks the event loop (requests, SSE, child reaping), so only startup waits
    // that long; requests wait at most REQUEST_BUSY_TIMEOUT_MS.
    this.database.run("PRAGMA busy_timeout = 5000");
    this.database.run("PRAGMA journal_mode = WAL");
    this.database.run("PRAGMA synchronous = NORMAL");
    this.database.run("CREATE TABLE IF NOT EXISTS project (id TEXT PRIMARY KEY NOT NULL, info TEXT NOT NULL)");
    this.database.run(`PRAGMA busy_timeout = ${REQUEST_BUSY_TIMEOUT_MS}`);
  }

  /** Release the bridge's project database at shutdown. */
  close(): void {
    this.database.close();
  }

  private readProject(id: string): ProjectInfo | undefined {
    const row = this.database.query<{ info: string }, [string]>("SELECT info FROM project WHERE id = ?").get(id);
    return row ? JSON.parse(row.info) as ProjectInfo : undefined;
  }

  private saveProject(project: ProjectInfo): void {
    this.database.run("INSERT INTO project (id, info) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET info = excluded.info", [
      project.id, JSON.stringify(project),
    ]);
  }

  /**
   * Resolve a directory to its project, registering it and publishing events on first sight.
   * `activeAt` is a Pi session's last activity in the folder. Daisy Bloom: a plain location read does
   * not move an existing project to the top: Rune reads every listed project's location when it
   * adds them, so the order follows session activity instead (packages/core/src/location-lifecycle.ts
   * also activates on session events).
   */
  async resolveLocation(requestedDir: string, activeAt?: number): Promise<LocationInfo> {
    const directory = await resolveRealDirectory(requestedDir);
    const worktreeRoot = await gitTopLevel(directory);
    const isGit = worktreeRoot !== undefined;
    const worktrees = isGit ? await gitWorktreeDirs(worktreeRoot) : [];
    const canonical = worktrees[0] ?? worktreeRoot ?? directory;
    const id = isGit ? await gitProjectId(canonical) : sha1(canonical);
    const sandboxes = worktrees.filter((dir) => dir !== canonical);
    const now = Date.now();
    const touch = (existing: ProjectInfo | undefined): ProjectInfo => existing
      ? { ...existing, canonical, ...(isGit ? { vcs: "git" } : {}), sandboxes, time: { ...existing.time, active: Math.max(existing.time.active, activeAt ?? 0) } }
      : { id, canonical, ...(isGit ? { vcs: "git" } : {}), time: { created: now, updated: now, active: activeAt ?? now }, sandboxes };
    let project: ProjectInfo;
    try {
      project = this.database.transaction(() => {
        const next = touch(this.readProject(id));
        this.saveProject(next);
        return next;
      }).immediate();
    } catch (error) {
      // Rune resolves locations at boot: another bridge's write must not fail it, only skip saving activity.
      if (!(error instanceof SQLiteError && error.code?.startsWith("SQLITE_BUSY"))) throw error;
      console.error(`Daisy Bloom projects database is busy; activity for project ${id} not saved`);
      project = touch(this.readProject(id));
    }

    if (!this.seenLocations.has(directory)) {
      this.seenLocations.add(directory);
      this.events.publish("worktree.resolved", { projectID: id, directory, previous: sha1(directory) }, id);
      this.events.publish("project.updated", project, undefined, { directory });
      if (isGit) {
        const branch = await gitCurrentBranch(directory);
        if (branch) this.events.publish("vcs.branch.updated", { branch }, undefined, { directory });
      }
    }

    return { directory, project: { id, directory: worktreeRoot ?? directory, canonical } };
  }

  /** Register each existing folder of Pi's session history once, active at its newest session. */
  async importPiHistory(folders: readonly PiHistoryFolder[]): Promise<void> {
    const latest = new Map<string, number>();
    for (const { cwd, lastActivityAt } of folders) {
      if (this.importedFolders.has(cwd)) continue;
      latest.set(cwd, Math.max(latest.get(cwd) ?? 0, lastActivityAt));
    }
    await Promise.all([...latest].map(async ([cwd, lastActivityAt]) => {
      this.importedFolders.add(cwd);
      if (existsSync(cwd)) await this.resolveLocation(cwd, lastActivityAt);
    }));
  }

  /** List registered projects whose folder still exists, sorted by most recently active. */
  listProjects(archived = false): ProjectInfo[] {
    return this.database.query<{ info: string }, []>("SELECT info FROM project").all()
      .map(row => JSON.parse(row.info) as ProjectInfo)
      .filter((project) => (archived ? project.time.archived !== undefined : project.time.archived === undefined))
      // Pi's history keeps sessions of deleted folders and worktrees; Rune cannot open those.
      .filter((project) => existsSync(project.canonical))
      .sort((a, b) => b.time.active - a.time.active);
  }

  /** Update mutable metadata on a registered project. */
  updateProject(projectID: string, patch: ProjectPatch): ProjectInfo | undefined {
    const existing = this.readProject(projectID);
    if (!existing) return undefined;
    const now = Date.now();
    const next: ProjectInfo = {
      ...existing,
      ...(patch.canonical !== undefined ? { canonical: resolve(patch.canonical) } : {}),
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.icon !== undefined ? { icon: { ...existing.icon, ...patch.icon } } : {}),
      ...(patch.commands !== undefined ? { commands: { ...existing.commands, ...patch.commands } } : {}),
      time: {
        ...existing.time,
        updated: now,
        ...(patch.time?.archived !== undefined ? { archived: patch.time.archived } : {}),
      },
    };
    this.saveProject(next);
    this.events.publish("project.updated", next, undefined, { directory: next.canonical });
    return next;
  }

  /** List git worktrees belonging to `projectID`, or `[]` for non-git / unknown projects. */
  async listWorktrees(projectID: string): Promise<WorktreeDirectory[]> {
    const project = this.readProject(projectID);
    if (!project || project.vcs !== "git") return [];
    const dirs = await gitWorktreeDirs(project.canonical);
    return dirs.map((directory) => ({ directory }));
  }

  /** Create a linked git worktree for `input.projectID`. */
  async createWorktree(input: WorktreeCreateInput): Promise<{ ok: true; directory: string } | { ok: false; status: number; message: string }> {
    const project = this.readProject(input.projectID);
    if (!project) return { ok: false, status: 404, message: "Project not found" };
    if (project.vcs !== "git") return { ok: false, status: 400, message: "Project is not a git repository" };

    const slug = sanitizeName(input.name ?? input.branch ?? `wt-${Date.now().toString(36)}`);
    const target = input.directory ? resolve(input.directory) : join(this.worktreeBase, project.id, slug);
    await mkdir(resolve(target, ".."), { recursive: true });

    const args = await buildWorktreeAddArgs(project.canonical, target, input);
    const result = await runGit(project.canonical, args);
    if (!result.ok) {
      return { ok: false, status: 400, message: result.stderr.trim() || "Failed to create worktree" };
    }
    const directory = await resolveRealDirectory(target);
    await this.syncWorktrees(project);
    return { ok: true, directory };
  }

  /** Remove a linked git worktree from `input.projectID`. */
  async removeWorktree(input: WorktreeRemoveInput): Promise<{ ok: true } | { ok: false; status: number; message: string }> {
    const project = this.readProject(input.projectID);
    if (!project) return { ok: false, status: 404, message: "Project not found" };
    if (project.vcs !== "git") return { ok: false, status: 400, message: "Project is not a git repository" };

    const args = ["worktree", "remove", ...(input.force ? ["--force"] : []), resolve(input.directory)];
    const result = await runGit(project.canonical, args);
    if (!result.ok) {
      return { ok: false, status: 400, message: result.stderr.trim() || "Failed to remove worktree" };
    }
    await this.syncWorktrees(project);
    return { ok: true };
  }

  /** Prune stale worktree entries and re-sync a project's worktree list. */
  async refreshWorktrees(projectID: string): Promise<boolean> {
    const project = this.readProject(projectID);
    if (!project || project.vcs !== "git") return false;
    await runGit(project.canonical, ["worktree", "prune"]);
    await this.syncWorktrees(project);
    return true;
  }

  private async syncWorktrees(project: ProjectInfo): Promise<void> {
    const dirs = await gitWorktreeDirs(project.canonical);
    const updated: ProjectInfo = {
      ...project,
      sandboxes: dirs.filter((dir) => dir !== project.canonical),
      time: { ...project.time, updated: Date.now() },
    };
    this.saveProject(updated);
    this.events.publish("worktree.updated", { projectID: project.id }, undefined, { directory: project.canonical });
    this.events.publish("project.updated", updated, undefined, { directory: project.canonical });
  }
}

async function buildWorktreeAddArgs(repoDir: string, target: string, input: WorktreeCreateInput): Promise<string[]> {
  const startPoint = input.from ? await resolveStartPoint(input.from) : undefined;
  if (!input.branch) {
    return ["worktree", "add", "--detach", target, ...(startPoint ? [startPoint] : [])];
  }
  const exists = (await runGit(repoDir, ["show-ref", "--verify", "--quiet", `refs/heads/${input.branch}`])).ok;
  if (exists) return ["worktree", "add", target, input.branch];
  return ["worktree", "add", "-b", input.branch, target, ...(startPoint ? [startPoint] : [])];
}

async function resolveStartPoint(from: string): Promise<string | undefined> {
  const head = await runGit(from, ["rev-parse", "--verify", "HEAD"]);
  return head.ok ? head.stdout.trim() : undefined;
}

async function gitProjectId(canonical: string): Promise<string> {
  const roots = await runGit(canonical, ["rev-list", "--max-parents=0", "--all"]);
  if (roots.ok) {
    const first = roots.stdout.trim().split(/\r?\n/).filter(Boolean).sort()[0];
    if (first) return first;
  }
  return sha1(canonical);
}

function sha1(value: string): string {
  return createHash("sha1").update(value).digest("hex");
}

function sanitizeName(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "worktree";
}

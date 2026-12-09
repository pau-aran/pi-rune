import { Database, SQLiteError } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const REQUEST_BUSY_TIMEOUT_MS = 250;

/** Persisted bridge-owned metadata for Pi sessions (parent links and last viewed timestamps). */
export class SessionMetadataStore {
  private database: Database;

  constructor(stateDirectory?: string) {
    if (stateDirectory) mkdirSync(stateDirectory, { recursive: true, mode: 0o700 });
    this.database = new Database(stateDirectory ? join(stateDirectory, "sessions.sqlite") : ":memory:", { strict: true });
    // Match ProjectRegistry's WAL + bounded request busy_timeout so concurrent bridges never block SSE.
    this.database.run("PRAGMA busy_timeout = 5000");
    this.database.run("PRAGMA journal_mode = WAL");
    this.database.run("PRAGMA synchronous = NORMAL");
    this.database.run(`
      CREATE TABLE IF NOT EXISTS session_meta (
        session_id TEXT PRIMARY KEY NOT NULL,
        parent_id TEXT,
        viewed_at INTEGER
      )
    `);
    this.database.run(`
      CREATE TABLE IF NOT EXISTS session_move (
        session_id TEXT PRIMARY KEY NOT NULL,
        directory TEXT NOT NULL
      )
    `);
    this.database.run(`PRAGMA busy_timeout = ${REQUEST_BUSY_TIMEOUT_MS}`);
  }

  /** Close the underlying SQLite handle on bridge shutdown. */
  close(): void {
    this.database.close();
  }

  /** Return the persisted parent OpenCode session ID, if any. */
  getParent(sessionID: string): string | undefined {
    const row = this.database
      .query<{ parent_id: string | null }, [string]>("SELECT parent_id FROM session_meta WHERE session_id = ?")
      .get(sessionID);
    return row?.parent_id ?? undefined;
  }

  /** Persist a child session's parent OpenCode session ID. */
  setParent(sessionID: string, parentID: string): void {
    this.write(
      `INSERT INTO session_meta (session_id, parent_id) VALUES (?, ?)
       ON CONFLICT(session_id) DO UPDATE SET parent_id = excluded.parent_id`,
      [sessionID, parentID],
      `parent link for ${sessionID}`,
    );
  }

  /** Return the persisted `time.viewed` Unix millisecond timestamp, if any. */
  getViewedAt(sessionID: string): number | undefined {
    const row = this.database
      .query<{ viewed_at: number | null }, [string]>("SELECT viewed_at FROM session_meta WHERE session_id = ?")
      .get(sessionID);
    return typeof row?.viewed_at === "number" ? row.viewed_at : undefined;
  }

  /** Advance the persisted viewed timestamp to at least `at` and return the stored value. */
  markViewed(sessionID: string, at: number): number {
    const existing = this.getViewedAt(sessionID);
    const next = existing === undefined ? at : Math.max(existing, at);
    this.write(
      `INSERT INTO session_meta (session_id, viewed_at) VALUES (?, ?)
       ON CONFLICT(session_id) DO UPDATE SET viewed_at = MAX(COALESCE(session_meta.viewed_at, 0), excluded.viewed_at)`,
      [sessionID, next],
      `viewed timestamp for ${sessionID}`,
    );
    return next;
  }

  /** Remember the destination so project-specific Pi storage remains discoverable after restart. */
  setMovedDirectory(sessionID: string, directory: string): void {
    this.write(
      `INSERT INTO session_move VALUES (?, ?) ON CONFLICT(session_id) DO UPDATE SET directory = excluded.directory`,
      [sessionID, directory], `move destination for ${sessionID}`,
    );
  }

  /** Return the directory that holds this moved session's transcript. */
  movedDirectory(sessionID: string): string | undefined {
    return this.database.query<{ directory: string }, [string]>("SELECT directory FROM session_move WHERE session_id = ?")
      .get(sessionID)?.directory;
  }

  /** Include project-specific Pi stores in unscoped session lists. */
  movedDirectories(): string[] {
    return this.database.query<{ directory: string }, []>("SELECT DISTINCT directory FROM session_move").all().map(row => row.directory);
  }

  /** Remove all bridge-owned metadata for a deleted session. */
  delete(sessionID: string): void {
    this.write("DELETE FROM session_meta WHERE session_id = ?", [sessionID], `metadata for ${sessionID}`);
    this.write("DELETE FROM session_move WHERE session_id = ?", [sessionID], `move destination for ${sessionID}`);
  }

  private write(sql: string, params: (string | number)[], label: string): void {
    try {
      this.database.run(sql, params);
    } catch (error) {
      if (!(error instanceof SQLiteError && error.code?.startsWith("SQLITE_BUSY"))) throw error;
      console.error(`Daisy Bloom sessions database is busy; ${label} not saved`);
    }
  }
}

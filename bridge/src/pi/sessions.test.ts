import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PiSessionIndex } from "./sessions";

test("lists Pi JSONL metadata and only refreshes a file after its mtime or size changes", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "daisy-bloom-index-"));
  const file = join(cwd, "session.jsonl");
  const parentSession = join(cwd, "parent.jsonl");
  const mtime = new Date("2026-03-01T12:00:00Z");
  const fixture = (name: string) => [
    { type: "session", id: "ses_index", cwd, timestamp: "2026-03-01T10:00:00Z", parentSession },
    { type: "session_info", name: "old" },
    { type: "message", message: { role: "user", timestamp: 1772362800000, content: [
      { type: "text", text: "hello\u2028world" }, { type: "image" }, { type: "text", text: "again" },
    ] } },
    { type: "message", timestamp: "2026-03-01T11:30:00Z", message: { role: "assistant", content: [] } },
    { type: "session_info", name },
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n";
  try {
    await writeFile(file, fixture("latest") + "{partial");
    await utimes(file, mtime, mtime);
    await writeFile(join(cwd, "bad.jsonl"), "not a session\n");
    const index = new PiSessionIndex({ sessionDir: cwd });
    expect(await index.list(cwd)).toEqual([{
      id: "ses_index", cwd, path: file, parentSession, name: "latest",
      createdAt: Date.parse("2026-03-01T10:00:00Z"), lastActivityAt: Date.parse("2026-03-01T11:30:00Z"),
      firstUserMessage: "hello\u2028world again",
    }]);
    await writeFile(file, fixture("cached") + "{partial");
    await utimes(file, mtime, mtime);
    expect((await index.list(cwd))[0]?.name).toBe("latest");
    await utimes(file, mtime, new Date(mtime.getTime() + 1000));
    expect((await index.list(cwd))[0]?.name).toBe("cached");
    await writeFile(file, fixture("different file size"));
    await utimes(file, mtime, new Date(mtime.getTime() + 1000));
    expect((await index.list(cwd))[0]?.name).toBe("different file size");
    expect(await index.find("ses_index", cwd)).toBe(file);
    await rm(file);
    expect(await index.find("ses_index", cwd)).toBeUndefined();
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("resolves Pi session storage from the CLI, environment, project settings, global settings, or default bucket", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "daisy-bloom-index-"));
  const agentDir = join(cwd, "agent");
  const projectSettings = join(cwd, ".pi", "settings.json");
  const globalSettings = join(agentDir, "settings.json");
  try {
    await mkdir(join(cwd, ".pi"));
    await mkdir(agentDir);
    await writeFile(projectSettings, JSON.stringify({ sessionDir: "project-store" }));
    await writeFile(globalSettings, JSON.stringify({ sessionDir: "global-store" }));
    const env = { PI_CODING_AGENT_DIR: agentDir, PI_CODING_AGENT_SESSION_DIR: "env-store" };
    expect(await new PiSessionIndex({ env, sessionDir: "cli-store" }).sessionDirectory(cwd)).toBe(join(cwd, "cli-store"));
    expect(await new PiSessionIndex({ env }).sessionDirectory(cwd)).toBe(join(cwd, "env-store"));
    const index = new PiSessionIndex({ env: { PI_CODING_AGENT_DIR: agentDir } });
    expect(await index.sessionDirectory(cwd)).toBe(join(cwd, "project-store"));
    await rm(projectSettings);
    expect(await index.sessionDirectory(cwd)).toBe(join(cwd, "global-store"));
    await rm(globalSettings);
    const bucket = join(agentDir, "sessions", `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
    await mkdir(bucket, { recursive: true });
    const file = join(bucket, "default.jsonl");
    await writeFile(file, JSON.stringify({ type: "session", cwd, id: "ses_default", timestamp: "2026-03-01T10:00:00Z" }) + "\n");
    expect(await index.sessionDirectory(cwd)).toBe(bucket);
    expect(await index.find("ses_default")).toBe(file);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, link, mkdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

/** Path of the bridge's OpenCode message IDs for a Pi transcript. */
export function aliasPath(path: string): string {
  return `${path}.rune-ids.json`;
}

/** Relocate a closed Pi transcript while retaining its ID, entry tree and message-ID aliases. */
export async function movePiSessionFile(source: string, storage: string, cwd: string): Promise<void> {
  const body = await readFile(source, "utf8");
  const end = body.indexOf("\n");
  const header: unknown = JSON.parse(end === -1 ? body : body.slice(0, end));
  if (!header || typeof header !== "object" || !("type" in header) || header.type !== "session") {
    throw new Error("Cannot move a Pi transcript without a session header");
  }
  const target = join(storage, basename(source));
  const temp = `${target}.${randomUUID()}.tmp`;
  await mkdir(storage, { recursive: true, mode: 0o700 });
  try {
    await writeFile(temp, `${JSON.stringify({ ...header, cwd })}\n${end === -1 ? "" : body.slice(end + 1)}`, { mode: 0o600 });
    if (source === target) await rename(temp, target);
    else await transferPiSession(source, target, temp);
  } finally {
    await rm(temp, { force: true });
  }
}

async function transferPiSession(source: string, target: string, temp: string): Promise<void> {
  // Publish only a complete file, without overwriting a different session at the destination.
  const aliases = await copyFile(aliasPath(source), aliasPath(target), constants.COPYFILE_EXCL).then(() => true, (error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  });
  try {
    await link(temp, target);
    try {
      await unlink(source);
    } catch (error) {
      await rm(target, { force: true });
      throw error;
    }
  } catch (error) {
    if (aliases) await rm(aliasPath(target), { force: true });
    throw error;
  }
  if (aliases) await rm(aliasPath(source), { force: true }).catch(() => undefined);
}

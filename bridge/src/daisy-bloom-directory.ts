import { existsSync, renameSync } from "node:fs";
import { join } from "node:path";

/** Move the legacy config or state directory to its Daisy Bloom name if the destination is absent. */
export function daisyBloomDirectory(parent: string, prefix: "" | "." = ""): string {
  const directory = join(parent, `${prefix}daisy-bloom`);
  const legacy = join(parent, `${prefix}pi-rune`);
  if (!existsSync(directory) && existsSync(legacy)) {
    try {
      renameSync(legacy, directory);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
  }
  return directory;
}

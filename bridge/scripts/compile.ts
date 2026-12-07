import { createHash } from "node:crypto";
import { mkdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

const bridgeDir = resolve(import.meta.dir, "..");

function main() {
  const rawArgs = process.argv.slice(2);
  const args = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
  const parsed = parseCliArgs(args);
  if (!parsed) {
    console.error("Usage: compile.ts [--target <bun-target>] [--outfile <path>]");
    process.exit(2);
  }

  const isWindows = parsed.target ? parsed.target.includes("windows") : process.platform === "win32";
  const defaultOutfile = join(bridgeDir, "dist", isWindows ? "daisy-bloom-bridge.exe" : "daisy-bloom-bridge");
  const outfile = parsed.outfile ? resolve(parsed.outfile) : defaultOutfile;
  const entry = join(bridgeDir, "src", "index.ts");
  const version = resolveVersion();

  mkdirSync(dirname(outfile), { recursive: true });

  const command = [
    process.execPath,
    "build",
    "--compile",
    "--no-compile-autoload-dotenv",
    "--no-compile-autoload-bunfig",
    "--define",
    `__DAISY_BLOOM_BRIDGE_VERSION__=${JSON.stringify(version)}`,
  ];
  if (parsed.target) command.push("--target", parsed.target);
  command.push("--outfile", outfile, entry);

  const result = Bun.spawnSync(command, {
    cwd: bridgeDir,
    stdout: "inherit",
    stderr: "inherit",
  });
  if (result.exitCode !== 0) {
    process.exit(result.exitCode || 1);
  }

  const size = statSync(outfile).size;
  console.error(`daisy-bloom-bridge: compiled ${outfile} (${version}, ${size} bytes)`);
}

function parseCliArgs(args: string[]): { target?: string; outfile?: string } | undefined {
  try {
    const { values, positionals } = parseArgs({
      args,
      options: {
        target: { type: "string" },
        outfile: { type: "string" },
      },
      allowPositionals: false,
    });
    if (positionals.length > 0) return undefined;
    const target = values.target?.trim() || undefined;
    const outfile = values.outfile?.trim() || undefined;
    return { target, outfile };
  } catch {
    return undefined;
  }
}

function resolveVersion(): string {
  const envVersion = process.env.OPENCODE_RUNE_VERSION?.trim();
  if (envVersion) return envVersion;
  const rev = runGit(["rev-parse", "--short=12", "HEAD"]);
  if (!rev) return "local";
  const diff = runGit(["diff", "HEAD", "--", "src"]) ?? "";
  const untracked = runGit(["ls-files", "--others", "--exclude-standard", "--", "src"]) ?? "";
  if (!diff && !untracked) return `0.0.0-git-${rev}`;
  const hash = createHash("sha256").update(diff).update("\0").update(untracked).digest("hex").slice(0, 8);
  return `0.0.0-dev-${rev}-${hash}`;
}

function runGit(args: string[]): string | undefined {
  const result = Bun.spawnSync(["git", ...args], {
    cwd: bridgeDir,
    stdout: "pipe",
    stderr: "ignore",
  });
  if (result.exitCode !== 0) return undefined;
  return result.stdout.toString("utf8").trim();
}

main();

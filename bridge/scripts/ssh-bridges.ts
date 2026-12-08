// The gzipped bridges an installer ships for SSH hosts (bridge/docs/remote-ssh.md): the ssh plugin
// uploads the one for the host's platform, since the host can't download from private releases.
// Usage: bun run ssh-bridges -- <folder>   writes <folder>/daisy-bloom-bridge-<target>.gz
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";

const TARGETS = ["linux-x64-baseline", "linux-arm64"];

const [folder, ...rest] = process.argv.slice(2).filter((a) => a !== "--");
if (folder === undefined || rest.length > 0) {
  console.error("Usage: ssh-bridges.ts <folder>");
  process.exit(2);
}
const out = resolve(folder);
mkdirSync(out, { recursive: true });
const temp = mkdtempSync(join(tmpdir(), "ssh-bridges-"));
try {
  for (const target of TARGETS) {
    const binary = join(temp, `daisy-bloom-bridge-${target}`);
    const compile = Bun.spawnSync(
      [process.execPath, "run", join(import.meta.dir, "compile.ts"), "--target", `bun-${target}`, "--outfile", binary],
      { stdout: "inherit", stderr: "inherit" },
    );
    if (compile.exitCode !== 0) process.exit(compile.exitCode ?? 1);
    writeFileSync(join(out, `daisy-bloom-bridge-${target}.gz`), gzipSync(readFileSync(binary), { level: 9 }));
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}

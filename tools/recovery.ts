import { existsSync, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { loadVerifiedArtifact, readRecoverySet, VALID_ROLES, type VerifiedArtifact } from "./install.ts";

// An import only adds the three pinned application images. Never infer a
// new trust anchor from the source directory or copy settings_reset.
export function recovery(root: string, source?: string): VerifiedArtifact[] {
  if (source !== undefined) {
    const images = readRecoverySet(root, source);
    const local = join(root, ".local"), dir = join(local, "recovery");
    for (const folder of [local, dir]) {
      if (!existsSync(folder)) mkdirSync(folder, { mode: 0o700 });
      const stat = lstatSync(folder);
      if (!stat.isDirectory() || stat.uid !== process.getuid!()) throw Error("Need an owned directory at " + folder);
    }
    const files = images.map(image => ({ image, path: join(dir, basename(image.imagePath)) }));
    for (const { image, path } of files) {
      if (existsSync(path)) loadVerifiedArtifact(root, "restore", image.role);
    }
    for (const { image, path } of files) {
      if (!existsSync(path)) writeFileSync(path, image.bytes, { mode: 0o600, flag: "wx" });
    }
  }
  return VALID_ROLES.map(role => loadVerifiedArtifact(root, "restore", role));
}

if (import.meta.main) {
  try {
    const args = Bun.argv.slice(2);
    if (args.length && (args.length !== 2 || args[0] !== "--import")) throw Error("usage: bun run recovery [--import DIRECTORY]");
    const files = recovery(resolve(import.meta.dir, ".."), args[1] && resolve(args[1]));
    for (const { role, bytes, payloadBytes } of files)
      console.log("ZMK", role.padEnd(7), bytes.length, "bytes, verified SHA256 and", payloadBytes, "application bytes");
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

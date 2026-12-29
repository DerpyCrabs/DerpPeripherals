import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { loadVerifiedArtifact, VALID_ROLES } from "./install.ts";
import { verifyContracts } from "./build.ts";
import { recovery } from "./recovery.ts";
import { enterBootloader, findDongle } from "./bootloader.ts";

const root = resolve(import.meta.dir, "..");
const sdk = resolve(root, "../DerpL");
const derp = Bun.env.DERP || (existsSync(join(sdk, "bin/derp")) ? join(sdk, "bin/derp") : "derp");
const env = { ...Bun.env };
const compiler = Bun.which(derp);
if (compiler && !env.DERP_STD_DIR) {
  const std = resolve(dirname(compiler), "../std");
  if (existsSync(std)) env.DERP_STD_DIR = std;
}

// Keep application arguments separate from compiler options. No shell
// expansion, device detection, or implicit GUI launch in headless commands.
function run(argv: string[], capture = false): Buffer {
  const result = Bun.spawnSync(argv, {
    cwd: root, env, stdin: "inherit", stdout: capture ? "pipe" : "inherit", stderr: "inherit",
  });
  if (result.exitCode !== 0 || result.signalCode) {
    if (result.stdout) process.stderr.write(result.stdout);
    throw Error(`${argv[0]} ${argv[1] ?? ""} failed (${result.signalCode ?? result.exitCode})`);
  }
  if (capture && !result.stdout?.length) throw Error(`Empty output from ${argv[1]}`);
  return result.stdout ?? Buffer.alloc(0);
}

function buildBootloaderClient() {
  mkdirSync(join(root, "target"), { recursive: true });
  run([derp, "build", "diagnostics/bootloader.derp", "--release", "-I", "src", "-o", "target/bootloader"]);
}

function verify(args: string[]) {
  if (args.some(arg => arg !== "--offline")) throw Error("usage: bun run verify [--offline]");
  const bun = process.execPath;
  const target = join(root, "target");
  mkdirSync(target, { recursive: true });
  run([bun, "run", "typecheck"]);
  run([bun, "test", "tools"]);
  run([bun, "tools/import-layout.ts", "--check"]);
  verifyContracts();
  run([derp, "test", "--seed", "12345", "--sanitize"]);
  run([derp, "build", "diagnostics/main.derp", "--release", "-o", "target/diagnostics"]);
  buildBootloaderClient();
  run([derp, "build", ".", "--release", "-o", "target/peripherals"]);
  const app = join(target, "peripherals");
  for (const name of ["benchmark", "energy"]) {
    const report = run([app, name, "--seed", "12345"], true);
    const path = join(target, name + ".csv");
    writeFileSync(path, report);
    console.log("Wrote", path);
  }
  run([derp, "build", "ui", "--release", "-o", "target/slimboard_simulator"]);
  const ui = join(target, "slimboard_simulator");
  const original = join(target, "interactive.png");
  const window = mkdtempSync(join(target, "window-"));
  const timeline = join(window, "session.trace");
  const restored = join(window, "restored.png");
  run([ui, "--check-view", original, "--record", timeline]);
  const result = run([app, "replay", timeline], true);
  if (!result.includes("layer=1 mods=0 media=0 usages=37 suspended=false wake_requests=1 ") ||
      !result.includes("empty_after_recovery=true"))
    throw Error("Unexpected HID state in " + timeline);
  run([ui, "--replay", timeline, "--snapshot", restored]);
  if (!readFileSync(original).equals(readFileSync(restored))) throw Error("Rune replay differs in " + window);
  console.log("PASS identical Rune frame and expected HID state from recorded session");
  rmSync(window, { recursive: true });
  run([bun, "tools/build.ts", ...args]);
  for (const role of VALID_ROLES) loadVerifiedArtifact(root, "flash", role);
  run(["uv", "run", ...args, "tools/emulate.py", "--profile"]);
  if (existsSync(join(root, ".local/recovery"))) {
    recovery(root);
    console.log("Verified three local ZMK images for recovery.");
  } else {
    console.warn("No local ZMK recovery set. Import it before installation with bun run recovery --import DIR.");
  }
  console.log("Software checks passed. No boards accessed.");
}

try {
  const [name, ...args] = Bun.argv.slice(2);
  switch (name) {
    case "test": run([derp, "test", ...args]); break;
    case "simulator": case "replay": case "benchmark": case "energy": case "stress":
      run([derp, "run", ".", "--release", "--", name, ...args]); break;
    case "interactive": run([derp, "run", "ui", "--release", "--", ...args]); break;
    case "diagnostics": {
      if (args.length === 1 && args[0] === "--sudo") {
        const client = join(root, "target", "diagnostics");
        mkdirSync(dirname(client), { recursive: true });
        run([derp, "build", "diagnostics/main.derp", "--release", "-o", client]);
        run(["sudo", "-n", "--", client, findDongle().path]);
      } else {
        const paths = args.length ? args : [findDongle().path];
        run([derp, "run", "diagnostics/main.derp", "--release", "--", ...paths]);
      }
      break;
    }
    case "bootloader": await enterBootloader(root, args, buildBootloaderClient); break;
    case "verify": verify(args); break;
    default: throw Error("Unknown development command");
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}

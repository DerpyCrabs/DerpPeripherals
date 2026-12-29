#!/usr/bin/env bun
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "../..");

function parseTusbSrc(argv: string[]): string {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--tusb-src" && argv[i + 1]) {
      return resolve(argv[i + 1]);
    }
    if (arg.startsWith("--tusb-src=")) {
      return resolve(arg.slice("--tusb-src=".length));
    }
  }
  if (process.env.TUSB_SRC) {
    return resolve(process.env.TUSB_SRC);
  }
  return resolve(root, ".local/references/tinyusb");
}

const tusbSrc = parseTusbSrc(process.argv.slice(2));
const outDir = resolve(root, "target/usb-test");
mkdirSync(outDir, { recursive: true });

const binPath = resolve(outDir, "usb_test");

const commonFlags = [
  "-std=c11",
  "-O1",
  "-g",
  "-fno-omit-frame-pointer",
  "-fsanitize=address,undefined",
  `-I${resolve(root, "tests/usb/mock")}`,
  `-I${resolve(root, "tests/usb")}`,
  `-I${resolve(root, "board")}`,
  `-I${resolve(tusbSrc, "src")}`,
];

const tusbSources = [
  resolve(tusbSrc, "src/tusb.c"),
  resolve(tusbSrc, "src/common/tusb_fifo.c"),
  resolve(tusbSrc, "src/device/usbd.c"),
  resolve(tusbSrc, "src/class/hid/hid_device.c"),
];

const strictSources = [
  resolve(root, "board/usb.c"),
  resolve(root, "tests/usb/mock_dcd.c"),
  resolve(root, "tests/usb/test_usb.c"),
];

function runOrDie(cmd: string[], label: string): void {
  const proc = Bun.spawnSync(cmd, { stdout: "inherit", stderr: "inherit" });
  if (proc.exitCode !== 0) {
    console.error(`${label} failed with exit code ${proc.exitCode}`);
    process.exit(proc.exitCode ?? 1);
  }
}

const objects: string[] = [];

for (const [idx, src] of tusbSources.entries()) {
  const obj = resolve(outDir, `tusb_${idx}.o`);
  objects.push(obj);
  runOrDie(["clang", ...commonFlags, "-c", src, "-o", obj], `compile ${src}`);
}

for (const [idx, src] of strictSources.entries()) {
  const obj = resolve(outDir, `app_${idx}.o`);
  objects.push(obj);
  runOrDie(
    ["clang", ...commonFlags, "-Wall", "-Wextra", "-Werror", "-c", src, "-o", obj],
    `compile ${src}`,
  );
}

runOrDie(["clang", "-fsanitize=address,undefined", ...objects, "-o", binPath], "link usb_test");
runOrDie([binPath], "run usb_test");

import {
  chmodSync, constants, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { hkdfSync } from "node:crypto";
import { checkHex, checkImage, stackBudget } from "./firmware.ts";
import { deviceMap } from "./device.ts";
import { VALID_ROLES, type BoardRole, sha256Hex } from "./install.ts";

const dependencies = {
  nrfx: ["nordicsemi/nrfx", "5822caf07442042310103c391dd91cbcaaaa1beb"],
  tinyusb: ["hathach/tinyusb", "fcbfb48ea8a3d46a0927d73b25bb93aad926d7de"],
  CMSIS_5: ["ARM-software/CMSIS_5", "2b7495b8535bdcb306dac29b9ded4cfb679d7e5c"],
} as const;

const root = resolve(import.meta.dir, "..");
const local = join(root, ".local");
const out = join(root, "build");
const vendor = join(local, "references");
const nrfx = join(vendor, "nrfx");
const mdk = join(nrfx, "bsp/stable/mdk");
const chip = join(mdk, "nrf52/nrf52840");
const tusb = join(vendor, "tinyusb/src");
const target = "thumbv7em-none-eabihf";
const sibling = resolve(root, "../DerpL/bin/derp");
const derp = Bun.env.DERP ?? (existsSync(sibling) ? sibling : "derp");

function run(...cmd: string[]): string {
  const result = Bun.spawnSync(cmd, { cwd: root, env: process.env, maxBuffer: 16 * 1024 * 1024 });
  if (result.exitCode !== 0) {
    const log = result.stderr.toString() + result.stdout.toString();
    // Never echo lines from the local provisioning module, even on a failed build.
    throw Error(cmd[0] + " failed\n" + log.split("\n").filter(x => !/\d+u8,|const (ROOT|OTHER|USB_BOOT_KEY)/.test(x)).slice(0, 20).join("\n"));
  }
  return result.stdout.toString().trim();
}

function privateDir(dir: string) {
  if (!existsSync(dir)) mkdirSync(dir, { mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid!()) throw Error("Need an owned directory at " + dir);
  if (stat.mode & 0o077) chmodSync(dir, 0o700);
}

function prepare(offline: boolean) {
  privateDir(vendor);
  for (const [name, [repo, rev]] of Object.entries(dependencies)) {
    const dir = join(vendor, name);
    if (!existsSync(dir)) {
      if (offline) throw Error("Missing " + name + " in offline mode");
      const tmp = mkdtempSync(join(vendor, name + "-"));
      try {
        run("git", "init", "--quiet", tmp);
        run("git", "-C", tmp, "fetch", "--quiet", "--depth=1", "https://github.com/" + repo + ".git", rev);
        run("git", "-C", tmp, "checkout", "--quiet", "--detach", rev);
        renameSync(tmp, dir);
      } finally { if (existsSync(tmp)) rmSync(tmp, { recursive: true }); }
    }
    if (run("git", "-C", dir, "rev-parse", "HEAD") !== rev ||
        run("git", "-C", dir, "status", "--porcelain") !== "") {
      throw Error("Expected clean " + name + " at " + rev + " in " + dir);
    }
  }
  const map = deviceMap(readFileSync(join(chip, "nrf52840.svd"), "utf8"));
  if (map !== readFileSync("board/nrf.derp", "utf8")) throw Error("Stale register map, run bun tools/device.ts " + join(chip, "nrf52840.svd"));
}

export function pairedKeys(path: string): Buffer {
  if (!existsSync(path)) {
    writeFileSync(path, crypto.getRandomValues(new Uint8Array(64)), { flag: "wx", mode: 0o600 });
  }
  return readPairedKeys(path);
}

// Host maintenance must never create a new set when the original is missing.
export function readPairedKeys(path: string): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid!() || stat.mode & 0o077 || stat.size !== 64)
      throw Error("Pairing file must be a private, owned 64-byte file");
    const keys = readFileSync(fd);
    const left = keys.subarray(0, 32), right = keys.subarray(32);
    if (keys.length !== 64 || left.equals(right) || left.every(b => !b) || right.every(b => !b))
      throw Error("Invalid pairing file");
    return keys;
  } finally { closeSync(fd); }
}

export function usbBootKey(keys: Buffer): Buffer {
  return Buffer.from(hkdfSync("sha256", keys, "", "DerpPeripherals USB bootloader v1", 32));
}

export function moduleFor(role: BoardRole, keys: Buffer): string {
  const index = VALID_ROLES.indexOf(role);
  const bytes = (at: number) => "[" + Array.from(keys.subarray(at, at + 32), b => b + "u8").join(",") + "]";
  // Public device-set identifier. It is just an address filter. Authentication
  // is done separately with the per-peer root keys and fresh session keys.
  const network = new Bun.CryptoHasher("sha256").update("DerpPeripherals RF v1").update(keys).digest();
  const base = (offset: number) => network.readUInt32LE(offset) & 0x00ffffff;
  return "pub const ROLE: usize = " + index + "usize;\n" +
    "pub const UPLINK: u32 = " + (0x7a000000 + base(0)) + "u32;\n" +
    "pub const DOWNLINK: u32 = " + (0xb5000000 + base(4)) + "u32;\n" +
    "pub const ROOT: [u8; 32] = " + bytes(index === 1 ? 32 : 0) + ";\n" +
    (index === 2 ? "pub const OTHER: [u8; 32] = " + bytes(32) + ";\n" +
      "pub const USB_BOOT_KEY: [u8; 32] = [" + Array.from(usbBootKey(keys), b => b + "u8").join(",") + "];\n" : "");
}

const cflags = [
  "--target=" + target, "-mcpu=cortex-m4", "-mthumb", "-mfpu=fpv4-sp-d16", "-mfloat-abi=hard",
  "-ffreestanding", "-fno-builtin", "-nostdlibinc", "-Oz", "-g", "-fstack-size-section",
  "-ffunction-sections", "-fdata-sections", "-fno-unwind-tables", "-fno-asynchronous-unwind-tables",
  "-DNRF52840_XXAA", "-Iboard", "-Iboard/include", "-I" + tusb, "-I" + nrfx,
  "-I" + nrfx + "/drivers/include", "-I" + nrfx + "/bsp/stable", "-I" + mdk,
  "-I" + vendor + "/CMSIS_5/CMSIS/Core/Include",
];

function compile(src: string, dir: string, ...extra: string[]): string {
  const obj = join(dir, src.slice(src.lastIndexOf("/") + 1) + ".o");
  run("clang", ...cflags, ...extra, "-c", src, "-o", obj);
  return obj;
}

const usbSources = ["board/usb.c", "board/usb_nrf.c", ...["tusb.c", "common/tusb_fifo.c",
  "device/usbd.c", "class/hid/hid_device.c"].map(name => join(tusb, name))];

function build(role: BoardRole, common: string[], keys: Buffer, tmp: string) {
  const dir = join(tmp, role);
  privateDir(dir);
  writeFileSync(join(dir, "paired.derp"), moduleFor(role, keys), { mode: 0o600 });
  const usb = role === "dongle";
  const objects = [join(dir, "firmware.o"), ...common, compile("board/start.S", dir, ...(usb ? ["-DDP_DONGLE"] : []))];
  if (usb) for (const file of usbSources) objects.push(compile(file, dir));
  run(derp, "build", usb ? "board/dongle.derp" : "board/half.derp",
    "--target", target, "--freestanding", "--no-alloc", "-I", "src", "-I", "board", "-I", dir,
    "--target-dir", join(dir, "cache"), "--obj", "--release", "-g", "-o", objects[0]);
  const stem = join(tmp, "slimboard_" + role);
  const elf = stem + ".elf";
  run("ld.lld", "--gc-sections", "--no-undefined", "--fatal-warnings", "-z", "max-page-size=256",
    "-T", "board/xiao.ld", "-Map=" + stem + ".map", "-o", elf, ...objects);
  run("llvm-objcopy", "-O", "binary", elf, stem + ".bin");
  run("llvm-objcopy", "-O", "ihex", elf, stem + ".hex");
  if (run("llvm-nm", "-u", elf)) throw Error(role + " has unresolved symbols");
  const binary = readFileSync(stem + ".bin");
  const { uf2, flash, ram, stack } = checkImage(readFileSync(elf), binary, role, run("llvm-nm", "-n", elf));
  checkHex(readFileSync(stem + ".hex", "utf8"), binary);
  writeFileSync(stem + ".uf2", uf2);
  const frames = run("llvm-readelf", "--stack-sizes", elf);
  const { maxFrame, estimate } = stackBudget(frames, run("llvm-readelf", "-sW", elf), role);
  const disassembly = run("llvm-objdump", "-d", "--no-show-raw-insn", elf);
  if (/<dl_const_\w+_(?:ROOT|OTHER)>:/.test(disassembly))
    throw Error("Provisioning constants found in executable section");
  for (const instr of ["cpsid", "wfi", "dmb", "dsb", "isb", "ldrex", "strex"]) {
    if (!new RegExp("\\b" + instr + "\\b").test(disassembly)) throw Error("Missing instruction " + instr);
  }
  writeFileSync(stem + ".stack", frames + "\n");
  console.log(role.padEnd(7), "Flash", flash, "B  static RAM", ram, "B  stack estimate/reserve", estimate + "/" + stack, "B  largest frame", maxFrame, "B");
  return sha256Hex(uf2);
}

const VERIFIED_PROTOCOL_MODULES = [
  "src/timebase.derp",
  "src/radio_frame.derp",
  "src/matrix.derp",
  "src/hid.derp",
  "src/layout.derp",
  "src/keyboard.derp",
] as const;

const VERIFIED_BOARD_MODULES = [
  "board/platform.derp",
  "board/radio.derp",
] as const;

export function verifyContracts() {
  if (!process.env.DERP_STD_DIR && existsSync(resolve(derp, "../../std")))
    process.env.DERP_STD_DIR = resolve(derp, "../../std");
  const cache = join(root, "target/verify-cache");
  mkdirSync(cache, { recursive: true });
  for (const mod of VERIFIED_PROTOCOL_MODULES) {
    const out = run(derp, "verify", mod, "--freestanding", "--no-alloc",
      "-I", "src", "--verify-cache-dir", cache);
    console.log(mod.padEnd(22), out);
  }
  const tmp = mkdtempSync(join(tmpdir(), "derp-verify-"));
  try {
    writeFileSync(join(tmp, "paired.derp"),
      "pub const ROLE: usize = 0usize;\n" +
      "pub const UPLINK: u32 = 0x7a000001u32;\n" +
      "pub const DOWNLINK: u32 = 0xb5000001u32;\n" +
      "pub const ROOT: [u8; 32] = [1u8; 32];\n",
      { mode: 0o600 });
    for (const mod of VERIFIED_BOARD_MODULES) {
      const out = run(derp, "verify", mod, "--freestanding", "--no-alloc",
        "-I", "src", "-I", "board", "-I", tmp, "--verify-cache-dir", cache);
      console.log(mod.padEnd(22), out);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function main(args: string[]) {
  if (args.some(x => x !== "--offline" && x !== "--deps" && x !== "--verify"))
    throw Error("bun tools/build.ts [--offline] [--deps] [--verify]");
  process.chdir(root);
  if (args.includes("--verify")) {
    verifyContracts();
    if (args.every(x => x === "--verify")) return;
  }
  process.umask(0o077);
  privateDir(local);
  prepare(args.includes("--offline"));
  if (args.includes("--deps")) return;
  privateDir(out);
  const path = join(local, "pairing.bin");
  if (!existsSync(path) && existsSync(join(out, "manifest.json")))
    throw Error("Existing images but no local pairing file. Restore it before rebuilding this set.");
  const keys = pairedKeys(path);
  const tmp = mkdtempSync(join(local, "firmware-"));
  try {
    process.env.TMPDIR = tmp;
    if (!process.env.DERP_STD_DIR && existsSync(resolve(derp, "../../std")))
      process.env.DERP_STD_DIR = resolve(derp, "../../std");
    const common = ["board/start.c", "board/memory.c", join(chip, "system_nrf52840.c")].map(f => compile(f, tmp));
    const hashes = {} as Record<BoardRole, string>;
    for (const role of VALID_ROLES) hashes[role] = build(role, common, keys, tmp);
    if (new Set(Object.values(hashes)).size !== VALID_ROLES.length) throw Error("Images must be distinct");
    writeFileSync(join(tmp, "manifest.json"), JSON.stringify(hashes, null, 2) + "\n");
    for (const role of VALID_ROLES) for (const ext of ["elf", "hex", "map", "bin", "uf2", "stack"]) {
      const file = "slimboard_" + role + "." + ext;
      renameSync(join(tmp, file), join(out, file));
    }
    renameSync(join(tmp, "manifest.json"), join(out, "manifest.json"));
    console.log("Verified private images in build/. Keep the images and .local/pairing.bin private.");
  } finally {
    keys.fill(0);
    rmSync(tmp, { recursive: true });
  }
}

if (import.meta.main) main(Bun.argv.slice(2));

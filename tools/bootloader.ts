import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { readPairedKeys, usbBootKey } from "./build.ts";

type Options = { execute: boolean; sudo: boolean };
type Dongle = { path: string; port: string; number: number; supported: boolean };
const feature = Buffer.from("0600ff0904a10185050905150026ff0075089520b102c0", "hex");
const diagnostics = Buffer.from("0600ff0901a10185030902150026ff0075089524b102850409039504b102c0", "hex");
const usage = "bun run bootloader dongle [--execute [--sudo]]";

function usbIdentity(port: string) {
  const field = (name: string) => readFileSync(join(port, name), "utf8").trim();
  const number = Number(field("devnum"));
  if (!Number.isInteger(number) || number < 1 || number > 127) throw Error("Invalid USB device number");
  return { id: field("idVendor") + ":" + field("idProduct"), number };
}

export function parseBoot(args: string[]): Options {
  if (args[0] !== "dongle" || args.length > 3 ||
      (args.length > 1 && args[1] !== "--execute") || (args.length === 3 && args[2] !== "--sudo"))
    throw Error(usage);
  return { execute: args.length > 1, sudo: args.length === 3 };
}

export function findDongle(directory = "/sys/class/hidraw"): Dongle {
  const found: Dongle[] = [];
  for (const name of readdirSync(directory)) {
    if (!/^hidraw[0-9]+$/.test(name)) continue;
    const hid = realpathSync(join(directory, name, "device"));
    const fields = readFileSync(join(hid, "uevent"), "utf8").split("\n");
    if (!fields.includes("HID_ID=0003:00001209:00000001") ||
        !fields.includes("HID_NAME=DerpPeripherals DerpPeripherals Dongle")) continue;
    const port = dirname(dirname(hid));
    if (!/^\d+-\d+(?:\.\d+)*$/.test(basename(port)) || basename(dirname(hid)) !== basename(port) + ":1.0")
      throw Error("Unexpected dongle USB path");
    const usb = usbIdentity(port);
    if (usb.id !== "1209:0001") throw Error("Unexpected USB device");
    const descriptor = readFileSync(join(hid, "report_descriptor"));
    if (!descriptor.subarray(-diagnostics.length).equals(diagnostics)) throw Error("Unknown dongle descriptor");
    const update = descriptor.subarray(-diagnostics.length - feature.length, -diagnostics.length);
    found.push({ path: "/dev/" + name, port, number: usb.number, supported: update.equals(feature) });
  }
  if (found.length !== 1) throw Error(`Expected one DerpPeripherals dongle, found ${found.length}`);
  return found[0]!;
}

export function loaderOnPort(target: Dongle): boolean {
  try {
    const usb = usbIdentity(target.port);
    return usb.id === "2886:0045" && usb.number !== target.number;
  } catch (error) {
    if (error instanceof Error && "code" in error && ["ENOENT", "ENODEV", "EIO"].includes(String(error.code)))
      return false;
    throw error;
  }
}

export async function enterBootloader(root: string, args: string[], build: () => void) {
  const options = parseBoot(args);
  const target = findDongle();
  console.log(`Dongle ${target.path} on USB ${basename(target.port)}`);
  if (!options.execute) {
    console.log("Dry run. No HID requests sent. " + (target.supported ?
      "Authenticated UF2 entry available." : "This firmware needs a manual double Reset."));
    return;
  }
  if (!target.supported) throw Error("Current dongle firmware needs a manual double Reset");
  build();
  const current = findDongle();
  if (target.path !== current.path || target.port !== current.port || target.number !== current.number || !current.supported)
    throw Error("Dongle changed during build");
  const keys = readPairedKeys(join(root, ".local", "pairing.bin"));
  const key = usbBootKey(keys);
  keys.fill(0);
  try {
    const cmd = [join(root, "target", "bootloader"), "--enter-uf2", target.path];
    if (options.sudo) cmd.unshift("sudo", "-n", "--");
    const result = Bun.spawnSync(cmd, { stdin: key, stdout: "inherit", stderr: "inherit" });
    if (result.signalCode || (result.exitCode !== 0 && result.exitCode !== 3))
      throw Error("Dongle maintenance command failed. No automatic retry.");
  } finally { key.fill(0); }
  // EP0 can disappear before Linux sees the status stage. A successful
  // ioctl alone also cannot prove that the dongle accepted the MAC.
  for (let i = 0; i < 80; ++i) {
    if (loaderOnPort(target)) {
      console.log("Seeed UF2 bootloader detected on the same USB port. No firmware written.");
      return;
    }
    await Bun.sleep(125);
  }
  throw Error("UF2 did not appear on the original port. No retry or firmware write.");
}

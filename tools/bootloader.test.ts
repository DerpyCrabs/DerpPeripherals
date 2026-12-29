import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findDongle, loaderOnPort, parseBoot } from "./bootloader.ts";

test("UF2 entry needs an explicit target and execution switch", () => {
  expect(parseBoot(["dongle"])).toEqual({ execute: false, sudo: false });
  expect(parseBoot(["dongle", "--execute"])).toEqual({ execute: true, sudo: false });
  expect(parseBoot(["dongle", "--execute", "--sudo"])).toEqual({ execute: true, sudo: true });
  for (const bad of [[], ["left"], ["right", "--execute"], ["dongle", "--sudo"], ["dongle", "--write"],
                     ["dongle", "--execute", "--execute"], ["dongle", "--execute", "--sudo", "anything"]])
    expect(() => parseBoot(bad)).toThrow();
});

test("only one identified dongle, with the original USB port and a new Seeed enumeration", () => {
  const dir = mkdtempSync(join(tmpdir(), "derp-usb-"));
  try {
    const port = join(dir, "1-7.3");
    const hid = join(port, "1-7.3:1.0", "0003:1209:0001.0010");
    mkdirSync(hid, { recursive: true });
    const add = (name: string) => {
      mkdirSync(join(dir, name));
      symlinkSync(hid, join(dir, name, "device"));
    };
    add("hidraw34");
    const write = (node: string, value: string) => writeFileSync(join(port, node), value + "\n");
    write("devnum", "42");
    write("idVendor", "1209");
    write("idProduct", "0001");
    const identity = "HID_ID=0003:00001209:00000001\nHID_NAME=DerpPeripherals DerpPeripherals Dongle";
    writeFileSync(join(hid, "uevent"), identity + " unrelated\n");
    expect(() => findDongle(dir)).toThrow("found 0");
    writeFileSync(join(hid, "uevent"), identity + "\n");
    const report = join(hid, "report_descriptor");
    const diag = "0600ff0901a10185030902150026ff0075089524b102850409039504b102c0";
    const entry = "0600ff0904a10185050905150026ff0075089520b102c0";
    writeFileSync(report, Buffer.from(entry, "hex"));
    expect(() => findDongle(dir)).toThrow("descriptor");
    writeFileSync(report, Buffer.from(diag, "hex"));
    expect(findDongle(dir).supported).toBe(false);
    writeFileSync(report, Buffer.from("05010906" + entry + diag, "hex"));
    const target = findDongle(dir);
    expect(target).toEqual({ path: "/dev/hidraw34", port, number: 42, supported: true });
    add("hidraw35");
    expect(() => findDongle(dir)).toThrow("found 2");
    expect(loaderOnPort(target)).toBe(false);
    write("idVendor", "2886");
    write("idProduct", "0045");
    expect(loaderOnPort(target)).toBe(false);
    write("devnum", "43");
    expect(loaderOnPort(target)).toBe(true);
    expect(loaderOnPort({ ...target, port: join(dir, "1-8") })).toBe(false);
    write("idProduct", "0044");
    expect(loaderOnPort(target)).toBe(false);
  } finally { rmSync(dir, { recursive: true }); }
});

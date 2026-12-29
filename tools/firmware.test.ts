import { describe, test, expect } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { moduleFor, pairedKeys, readPairedKeys, usbBootKey } from "./build.ts";
import { checkHex, checkImage, stackBudget } from "./firmware.ts";
import { APP_START } from "./uf2.ts";

test("provision only the authorized root per half and persist both across rebuilds", () => {
  const dir = mkdtempSync(join(tmpdir(), "derp-pair-"));
  try {
    const path = join(dir, "test.bin");
    expect(() => readPairedKeys(path)).toThrow();
    const keys = pairedKeys(path);
    expect(keys.equals(pairedKeys(path))).toBe(true);
    const l = moduleFor("left", keys), r = moduleFor("right", keys), d = moduleFor("dongle", keys);
    const data = (m: string) => m.split(" = [")[1].split("]")[0];
    expect(l.includes(data(r))).toBe(false);
    expect(r.includes(data(l))).toBe(false);
    expect(d.includes(data(l)) && d.includes(data(r))).toBe(true);
    const admin = Array.from(usbBootKey(keys), b => b + "u8").join(",");
    expect(d.includes(admin)).toBe(true);
    expect(l.includes(admin) || r.includes(admin)).toBe(false);
    symlinkSync(path, path + ".link");
    expect(() => pairedKeys(path + ".link")).toThrow();
    chmodSync(path, 0o644);
    expect(() => pairedKeys(path)).toThrow();
    chmodSync(path, 0o600);
    writeFileSync(path, Buffer.alloc(64, 77));
    expect(() => pairedKeys(path)).toThrow();
    writeFileSync(path, Buffer.alloc(63, 23));
    expect(() => pairedKeys(path)).toThrow();
  } finally { rmSync(dir, { recursive: true }); }
});

test("count aliases only once, cover USB callbacks and fail closed on missing stack metadata", () => {
  const frames = "  1200   firmware\n  8   memcpy, __aeabi_memcpy\n  16   RADIO_IRQHandler";
  const sym = "    1: 00027101   128 FUNC    LOCAL  DEFAULT     2 __aeabi_memcpy";
  expect(stackBudget(frames, sym, "dongle")).toEqual({maxFrame: 1200, estimate: 1224 + 24 + 16 + 864});
  expect(() => stackBudget(frames, sym.replace("__aeabi_memcpy", "unknown"), "left")).toThrow();
  expect(() => stackBudget(frames.replace("1200", "12000"), sym, "right")).toThrow();
});

test("Intel HEX checksum, image, end, addressing and no records after EOF", () => {
  const image = Buffer.from([1, 2, 3, 4]);
  const hex = ":020000040002F8\n:047000000102030482\n:00000001FF";
  checkHex(hex, image);
  for (const bad of [hex.slice(0, -12), hex + "\n:00000001FF", hex.replace("0482", "0483"),
                     hex.replace("0002F8", "0001F9"), hex.replace("0482", "0581")]) {
    expect(() => checkHex(bad, image)).toThrow();
  }
});

// Minimal read-only executable plus NOLOAD marker and stack. Keep the fixture independent
// of LLVM, local pairing data and the presence of a firmware build.
function fixture() {
  const elf = Buffer.alloc(0x210);
  elf.writeUInt32LE(0x464c457f);
  elf[4] = elf[5] = 1;
  elf.writeUInt16LE(2, 16);
  elf.writeUInt16LE(40, 18);
  elf.writeUInt32LE(APP_START + 257, 24);
  elf.writeUInt32LE(52, 28);
  elf.writeUInt32LE(0x05000400, 36);
  elf.writeUInt16LE(32, 42);
  elf.writeUInt16LE(3, 44);
  const stack = 0x2003c000;
  const code = [1, 256, APP_START, APP_START, 272, 272, 5, 256];
  const ram = [1, 0, stack, stack, 0, 16384, 6, 256];
  const marker = [1, 0, stack - 8, stack - 8, 0, 8, 6, 8];
  [...code, ...marker, ...ram].forEach((value, i) => elf.writeUInt32LE(value, 52 + i * 4));
  const image = elf.subarray(256);
  image.writeUInt32LE(0x20040000);
  for (let i = 1; i < 64; ++i) if (![7, 8, 9, 10, 13].includes(i)) image.writeUInt32LE(APP_START + 257, i * 4);
  const nm = ["Reset_Handler", "CLOCK_POWER_IRQHandler", "RADIO_IRQHandler", "GPIOTE_IRQHandler",
    "RNG_IRQHandler", "RTC1_IRQHandler", "Fault_Handler"].map(name => "00027100 T " + name).join("\n") +
    "\n20008000 D __data_start\n20008000 B __ram_end\n2003bff8 b fault\n20040000 A __stack_top\n2003c000 A __stack_limit\n00027110 A __flash_end";
  return { elf, image, nm };
}

describe("firmware program header guard", () => {
  test("accept a bounded image and reject disagreement between ELF and BIN", () => {
    const { elf, image, nm } = fixture();
    expect(checkImage(elf, image, "left", nm).flash).toEqual(image.length);
    expect(checkImage(elf, image, "left", nm).ram).toEqual(8);
    expect(() => checkImage(elf, image, "left", nm.replace("2003bff8", "20008050"))).toThrow();
    const other = Buffer.from(image);
    other[260] = 1;
    expect(() => checkImage(elf, other, "left", nm)).toThrow();
    expect(() => checkImage(elf, image, "left", nm + "\n00027100 T malloc")).toThrow();
  });
  for (const [label, offset, value] of [
    ["soft float", 36, 0x05000200], ["header under SoftDevice", 64, 0x20000],
    ["writable Flash", 76, 7], ["overflow", 68, 0xffffffff], ["invalid RAM", 92, 0x20007800],
    ["missing marker", 84, 0], ["marker overlaps stack", 104, 12], ["wrong stack", 124, 0x2003c008],
    ["wrong MSP", 256, 0x2003fff0], ["unexpected SysTick handler", 256 + 15 * 4, APP_START + 265],
    ["wrong RADIO vector", 256 + 17 * 4, APP_START + 264],
  ] as const) {
    test("reject " + label, () => {
      const { elf, image, nm } = fixture();
      elf.writeUInt32LE(value, offset);
      expect(() => checkImage(elf, image, "right", nm)).toThrow();
    });
  }
});

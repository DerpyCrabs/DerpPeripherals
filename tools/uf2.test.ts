import { describe, expect, test } from "bun:test";
import {
  APP_END,
  APP_START,
  FAMILY,
  checkBootInfo,
  packUf2,
  unpackUf2,
} from "./uf2";

const BLOCK_SIZE = 512;
const PAYLOAD_SIZE = 256;
const MAX_APP_SIZE = APP_END - APP_START;

function makeImage(
  size: number,
  msp = 0x20040000,
  reset = (APP_START + 8) | 1,
): Uint8Array {
  const img = new Uint8Array(size);
  for (let i = 8; i < size; i++) {
    img[i] = (i * 31 + 7) & 0xff;
  }
  if (size >= 8) {
    const dv = new DataView(img.buffer, img.byteOffset, img.byteLength);
    dv.setUint32(0, msp, true);
    dv.setUint32(4, reset, true);
  }
  return img;
}

function patchU32(
  buf: Uint8Array,
  blockIndex: number,
  fieldOffset: number,
  value: number,
): Uint8Array {
  const copy = buf.slice();
  const dv = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
  dv.setUint32(blockIndex * BLOCK_SIZE + fieldOffset, value >>> 0, true);
  return copy;
}

describe("uf2 constants", () => {
  test("exports exact nRF52840 XIAO app boundaries and family", () => {
    expect(APP_START).toBe(0x27000);
    expect(APP_END).toBe(0xea000);
    expect(FAMILY).toBe(0xada52840);
  });
});

describe("packUf2 and unpackUf2", () => {
  test("rejects an application requesting single-tap Reset on pack and unpack", () => {
    const img = makeImage(0x204);
    const view = new DataView(img.buffer, img.byteOffset, img.byteLength);
    view.setUint32(0x1fc, 0x87eeb07c, true);
    const uf2 = packUf2(img);
    expect(unpackUf2(uf2).subarray(0, img.length)).toEqual(img);
    // The third block begins at app + 0x200. Bytes 0..31 are the UF2 header.
    const bad = patchU32(uf2, 2, 32, 0x87eeb07c);
    expect(() => unpackUf2(bad)).toThrow(/single-tap Reset/);
    view.setUint32(0x200, 0x87eeb07c, true);
    expect(() => packUf2(img)).toThrow(/single-tap Reset/);
  });

  test("packs and unpacks minimal 10-byte image at start boundary", () => {
    const img = makeImage(10, 0x20000008, (APP_START + 8) | 1);
    const uf2 = packUf2(img);
    expect(uf2.byteLength).toBe(BLOCK_SIZE);

    const dv = new DataView(uf2.buffer, uf2.byteOffset, uf2.byteLength);
    expect(dv.getUint32(0, true)).toBe(0x0a324655);
    expect(dv.getUint32(4, true)).toBe(0x9e5d5157);
    expect(dv.getUint32(8, true)).toBe(0x2000);
    expect(dv.getUint32(12, true)).toBe(APP_START);
    expect(dv.getUint32(16, true)).toBe(PAYLOAD_SIZE);
    expect(dv.getUint32(20, true)).toBe(0);
    expect(dv.getUint32(24, true)).toBe(1);
    expect(dv.getUint32(28, true)).toBe(FAMILY);
    expect(dv.getUint32(508, true)).toBe(0x0ab16f30);

    const unpacked = unpackUf2(uf2);
    expect(unpacked.byteLength).toBe(PAYLOAD_SIZE);
    expect(unpacked.subarray(0, 10)).toEqual(img);
    expect(unpacked.subarray(10).every((b) => b === 0)).toBe(true);
  });

  test("packs and unpacks non-256-aligned multi-block image", () => {
    const img = makeImage(300, 0x20020000, (APP_START + 298) | 1);
    const uf2 = packUf2(img);
    expect(uf2.byteLength).toBe(2 * BLOCK_SIZE);

    const unpacked = unpackUf2(uf2);
    expect(unpacked.byteLength).toBe(2 * PAYLOAD_SIZE);
    expect(unpacked.subarray(0, 300)).toEqual(img);
    expect(unpacked.subarray(300).every((b) => b === 0)).toBe(true);
  });

  test("round-trips exact 256-byte aligned multi-block image", () => {
    const img = makeImage(1024, 0x2003fff8, (APP_START + 0x120) | 1);
    const uf2 = packUf2(img);
    expect(uf2.byteLength).toBe(4 * BLOCK_SIZE);
    expect(unpackUf2(uf2)).toEqual(img);
  });

  test("packs and unpacks exact max-size image up to APP_END", () => {
    const img = makeImage(MAX_APP_SIZE, 0x20040000, (APP_END - 2) | 1);
    const uf2 = packUf2(img);
    const expectedBlocks = MAX_APP_SIZE / PAYLOAD_SIZE;
    expect(uf2.byteLength).toBe(expectedBlocks * BLOCK_SIZE);

    const dv = new DataView(uf2.buffer, uf2.byteOffset, uf2.byteLength);
    const lastOff = (expectedBlocks - 1) * BLOCK_SIZE;
    expect(dv.getUint32(lastOff + 12, true)).toBe(APP_END - PAYLOAD_SIZE);
    expect(dv.getUint32(lastOff + 20, true)).toBe(expectedBlocks - 1);
    expect(dv.getUint32(lastOff + 24, true)).toBe(expectedBlocks);

    const unpacked = unpackUf2(uf2);
    expect(unpacked.byteLength).toBe(MAX_APP_SIZE);
    expect(unpacked[0]).toBe(img[0]);
    expect(unpacked[MAX_APP_SIZE - 1]).toBe(img[MAX_APP_SIZE - 1]);
  });

  test("handles Uint8Array subarrays with non-zero byteOffset", () => {
    const backing = new Uint8Array(64 + 512);
    const img = makeImage(256, 0x20010000, (APP_START + 0x40) | 1);
    backing.set(img, 17);
    const slice = backing.subarray(17, 17 + 256);

    const uf2 = packUf2(slice);
    const uf2Backing = new Uint8Array(33 + uf2.byteLength + 19);
    uf2Backing.set(uf2, 33);
    const uf2Slice = uf2Backing.subarray(33, 33 + uf2.byteLength);

    expect(unpackUf2(uf2Slice)).toEqual(img);
  });
});

describe("packUf2 validation errors", () => {
  test("rejects empty, too-small, and oversized images", () => {
    expect(() => packUf2(new Uint8Array(0))).toThrow();
    expect(() => packUf2(new Uint8Array(4))).toThrow();
    expect(() => packUf2(makeImage(8, 0x20040000, (APP_START + 8) | 1))).toThrow();
    expect(() => packUf2(makeImage(9, 0x20040000, (APP_START + 8) | 1))).toThrow();
    expect(() => packUf2(makeImage(MAX_APP_SIZE + 1))).toThrow();
  });

  test("rejects invalid MSP (out of SRAM or not 8-byte aligned per AAPCS)", () => {
    expect(() => packUf2(makeImage(64, 0x20000000))).toThrow();
    expect(() => packUf2(makeImage(64, 0x1ffffff8))).toThrow();
    expect(() => packUf2(makeImage(64, 0x20040008))).toThrow();
    expect(() => packUf2(makeImage(64, 0x20000004))).toThrow();
    expect(() => packUf2(makeImage(64, 0x20000001))).toThrow();
    expect(() => packUf2(makeImage(64, 0xffffffff))).toThrow();
  });

  test("rejects invalid Reset_Handler (non-Thumb or outside original image)", () => {
    expect(() => packUf2(makeImage(64, 0x20040000, APP_START + 8))).toThrow();
    expect(() => packUf2(makeImage(64, 0x20040000, APP_START | 1))).toThrow();
    expect(() => packUf2(makeImage(64, 0x20040000, (APP_START + 4) | 1))).toThrow();
    expect(() => packUf2(makeImage(64, 0x20040000, (APP_START + 6) | 1))).toThrow();
    // Outside original unpadded 64-byte image even though inside 256-byte UF2 block
    expect(() => packUf2(makeImage(64, 0x20040000, (APP_START + 64) | 1))).toThrow();
    expect(() => packUf2(makeImage(64, 0x20040000, (APP_START + 128) | 1))).toThrow();
    // Odd image length: last byte at APP_START + 14 cannot hold a 2-byte Thumb instruction
    expect(() => packUf2(makeImage(15, 0x20040000, (APP_START + 14) | 1))).toThrow();
    expect(() => packUf2(makeImage(64, 0x20040000, APP_END | 1))).toThrow();
  });
});

describe("unpackUf2 validation errors", () => {
  const valid2Block = packUf2(makeImage(512));

  test("rejects empty, truncated, and oversized UF2 streams", () => {
    expect(() => unpackUf2(new Uint8Array(0))).toThrow();
    expect(() => unpackUf2(valid2Block.subarray(0, 511))).toThrow();
    expect(() => unpackUf2(valid2Block.subarray(0, 513))).toThrow();
    expect(() => unpackUf2(new Uint8Array(256))).toThrow();

    const tooManyBlocks = new Uint8Array((MAX_APP_SIZE / PAYLOAD_SIZE + 1) * BLOCK_SIZE);
    expect(() => unpackUf2(tooManyBlocks)).toThrow();
  });

  test("rejects corrupted magic values at start and end", () => {
    expect(() => unpackUf2(patchU32(valid2Block, 0, 0, 0xdeadbeef))).toThrow();
    expect(() => unpackUf2(patchU32(valid2Block, 0, 4, 0xdeadbeef))).toThrow();
    expect(() => unpackUf2(patchU32(valid2Block, 0, 508, 0xdeadbeef))).toThrow();
    expect(() => unpackUf2(patchU32(valid2Block, 1, 0, 0x0a324654))).toThrow();
    expect(() => unpackUf2(patchU32(valid2Block, 1, 508, 0x0ab16f31))).toThrow();
  });

  test("rejects flags other than exact 0x2000", () => {
    expect(() => unpackUf2(patchU32(valid2Block, 0, 8, 0x0000))).toThrow();
    expect(() => unpackUf2(patchU32(valid2Block, 0, 8, 0x2001))).toThrow();
    expect(() => unpackUf2(patchU32(valid2Block, 0, 8, 0x3000))).toThrow();
    expect(() => unpackUf2(patchU32(valid2Block, 1, 8, 0x6000))).toThrow();
  });

  test("rejects wrong family IDs (board-specific, bootloader, unknown)", () => {
    expect(() => unpackUf2(patchU32(valid2Block, 0, 28, 0x28860044))).toThrow();
    expect(() => unpackUf2(patchU32(valid2Block, 0, 28, 0xd663823c))).toThrow();
    expect(() => unpackUf2(patchU32(valid2Block, 1, 28, 0x00000000))).toThrow();
  });

  test("rejects payload sizes other than 256", () => {
    expect(() => unpackUf2(patchU32(valid2Block, 0, 16, 0))).toThrow();
    expect(() => unpackUf2(patchU32(valid2Block, 0, 16, 128))).toThrow();
    expect(() => unpackUf2(patchU32(valid2Block, 1, 16, 255))).toThrow();
    expect(() => unpackUf2(patchU32(valid2Block, 1, 16, 476))).toThrow();
  });

  test("rejects bad block numbering and count mismatches", () => {
    // Duplicate blockNo
    expect(() => unpackUf2(patchU32(valid2Block, 1, 20, 0))).toThrow();
    // Skipped blockNo
    expect(() => unpackUf2(patchU32(valid2Block, 1, 20, 2))).toThrow();
    // Swapped blocks
    const swapped = new Uint8Array(valid2Block.byteLength);
    swapped.set(valid2Block.subarray(BLOCK_SIZE), 0);
    swapped.set(valid2Block.subarray(0, BLOCK_SIZE), BLOCK_SIZE);
    expect(() => unpackUf2(swapped)).toThrow();
    // Wrong numBlocks
    expect(() => unpackUf2(patchU32(valid2Block, 0, 24, 3))).toThrow();
    expect(() => unpackUf2(patchU32(valid2Block, 1, 24, 1))).toThrow();
  });

  test("rejects unaligned, out-of-bounds, gapped, or duplicate target addresses", () => {
    // Unaligned
    expect(() => unpackUf2(patchU32(valid2Block, 0, 12, APP_START + 4))).toThrow();
    expect(() => unpackUf2(patchU32(valid2Block, 1, 12, APP_START + 0x180))).toThrow();
    // SoftDevice / MBR / reserved / bootloader / UICR addresses
    expect(() => unpackUf2(patchU32(valid2Block, 0, 12, 0x00000000))).toThrow();
    expect(() => unpackUf2(patchU32(valid2Block, 0, 12, 0x00001000))).toThrow();
    expect(() => unpackUf2(patchU32(valid2Block, 0, 12, 0x00026f00))).toThrow();
    expect(() => unpackUf2(patchU32(valid2Block, 1, 12, APP_END))).toThrow();
    expect(() => unpackUf2(patchU32(valid2Block, 1, 12, 0x000ec000))).toThrow();
    expect(() => unpackUf2(patchU32(valid2Block, 1, 12, 0x000f4000))).toThrow();
    expect(() => unpackUf2(patchU32(valid2Block, 1, 12, 0x10001000))).toThrow();
    // Starts past APP_START
    let shifted = patchU32(valid2Block, 0, 12, APP_START + PAYLOAD_SIZE);
    shifted = patchU32(shifted, 1, 12, APP_START + 2 * PAYLOAD_SIZE);
    expect(() => unpackUf2(shifted)).toThrow();
    // Gap
    expect(() => unpackUf2(patchU32(valid2Block, 1, 12, APP_START + 2 * PAYLOAD_SIZE))).toThrow();
    // Duplicate address
    expect(() => unpackUf2(patchU32(valid2Block, 1, 12, APP_START))).toThrow();
  });

  test("rejects valid UF2 framing with corrupted vector table in payload", () => {
    // Corrupt MSP (offset 32 in block 0)
    expect(() => unpackUf2(patchU32(valid2Block, 0, 32, 0x20000004))).toThrow();
    expect(() => unpackUf2(patchU32(valid2Block, 0, 32, 0x20000000))).toThrow();
    // Corrupt Reset_Handler (offset 36 in block 0): clear Thumb bit or point past image end
    expect(() => unpackUf2(patchU32(valid2Block, 0, 36, APP_START + 8))).toThrow();
    expect(() => unpackUf2(patchU32(valid2Block, 0, 36, (APP_START + 512) | 1))).toThrow();
  });
});

describe("checkBootInfo", () => {
  const factoryCrlf =
    "UF2 Bootloader 0.6.1 lib/nrfx (v2.0.0) lib/tinyusb (0.12.0-145-g9775e7691) lib/uf2 (remotes/origin/configupdate-9-gadbb8c7)\r\n" +
    "Model: Seeed XIAO nRF52840\r\n" +
    "Board-ID: Seeed_XIAO_nRF52840\r\n" +
    "SoftDevice: S140 7.3.0\r\n";

  const upstreamLf =
    "UF2 Bootloader 0.8.0 lib/nrfx (v2.0.0) lib/tinyusb (0.15.0) lib/uf2 (0.1)\n" +
    "Model: Seeed XIAO nRF52840\n" +
    "Board-ID: nRF52840-SeeedXiao-v1\n" +
    "Date: Jun 28 2023\n" +
    "SoftDevice: S140 7.3.0\n";

  test("accepts factory and upstream non-Sense XIAO nRF52840 with CRLF or LF", () => {
    expect(() => checkBootInfo(factoryCrlf)).not.toThrow();
    expect(() => checkBootInfo(factoryCrlf.replaceAll("\r\n", "\n"))).not.toThrow();
    expect(() => checkBootInfo(factoryCrlf.trimEnd())).not.toThrow();
    expect(() => checkBootInfo(upstreamLf)).not.toThrow();
    expect(() => checkBootInfo(upstreamLf.replaceAll("\n", "\r\n"))).not.toThrow();
    expect(() => checkBootInfo(upstreamLf.trimEnd())).not.toThrow();
  });

  test("accepts the factory S140 spelling without accepting other versions", () => {
    expect(checkBootInfo(factoryCrlf.replace("S140 7.3.0", "S140 version 7.3.0"))).toBe("xiao");
    expect(() => checkBootInfo(factoryCrlf.replace("S140 7.3.0", "S140 version 7.2.0"))).toThrow();
  });

  test("rejects unverified Sense variants, Plus, and unknown boards", () => {
    expect(() =>
      checkBootInfo(factoryCrlf.replace("Seeed_XIAO_nRF52840", "Seeed_XIAO_nRF52840_Sense")),
    ).toThrow();
    expect(() =>
      checkBootInfo(upstreamLf.replace("nRF52840-SeeedXiao-v1", "nRF52840-SeeedXiaoSense-v1")),
    ).toThrow();
    expect(() =>
      checkBootInfo(upstreamLf.replace("Seeed XIAO nRF52840", "Seeed XIAO nRF52840 Plus")),
    ).toThrow();
    expect(() =>
      checkBootInfo(upstreamLf.replace("Seeed XIAO nRF52840", "Seeed XIAO nRF52840 Sense Plus")),
    ).toThrow();
    expect(() =>
      checkBootInfo(factoryCrlf.replace("Seeed_XIAO_nRF52840", "nRF52840-Feather-v1")),
    ).toThrow();
  });

  test("rejects wrong or missing SoftDevice, Model, Board-ID, or header", () => {
    expect(() => checkBootInfo("")).toThrow();
    expect(() => checkBootInfo("\r\n")).toThrow();
    expect(() => checkBootInfo(factoryCrlf.replace("UF2 Bootloader", "Other Bootloader"))).toThrow();
    expect(() => checkBootInfo(factoryCrlf.replace("UF2 Bootloader ", "UF2 BootloaderX "))).toThrow();
    expect(() => checkBootInfo(factoryCrlf.replace("S140 7.3.0", "S140 6.1.1"))).toThrow();
    expect(() => checkBootInfo(factoryCrlf.replace("S140 7.3.0", "not found"))).toThrow();
    expect(() => checkBootInfo(factoryCrlf.replace("SoftDevice: S140 7.3.0\r\n", ""))).toThrow();
    expect(() => checkBootInfo(factoryCrlf.replace("Model: Seeed XIAO nRF52840\r\n", ""))).toThrow();
    expect(() => checkBootInfo(factoryCrlf.replace("Board-ID: Seeed_XIAO_nRF52840\r\n", ""))).toThrow();
  });

  test("rejects duplicate fields and malformed lines", () => {
    expect(() => checkBootInfo(`${factoryCrlf}Model: Seeed XIAO nRF52840\r\n`)).toThrow();
    expect(() => checkBootInfo(`${factoryCrlf}model: Seeed XIAO nRF52840\r\n`)).toThrow();
    expect(() => checkBootInfo(`${factoryCrlf}Board-ID: Seeed_XIAO_nRF52840\r\n`)).toThrow();
    expect(() => checkBootInfo(`${factoryCrlf}SoftDevice: S140 7.3.0\r\n`)).toThrow();
    expect(() => checkBootInfo(`${upstreamLf}Date: Jun 29 2023\n`)).toThrow();
    expect(() => checkBootInfo(factoryCrlf.replace("Board-ID:", "\r\nBoard-ID:"))).toThrow();
    expect(() => checkBootInfo(`${factoryCrlf}GarbageLineWithoutColon\r\n`)).toThrow();
    expect(() => checkBootInfo(factoryCrlf.replace("\r\n", "\r"))).toThrow();
  });
});

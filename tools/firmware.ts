import { APP_START, APP_END, packUf2, unpackUf2 } from "./uf2.ts";
import type { BoardRole } from "./install.ts";

const RAM_START = 0x20008000;
const RAM_END = 0x20040000;
const STACK_BYTES = 16 * 1024;
const RETAINED_BYTES = 8;
const RETAINED_START = RAM_END - STACK_BYTES - RETAINED_BYTES;

// Deliberately conservative for this non-recursive firmware. Bound the main
// call chain by *all* machine frames. Allow a second copy of the complete C
// stack for TinyUSB's indirect ISR callbacks, and all non-USB handlers on top.
// Charge a full FP exception frame plus alignment (108 bytes) per exception.
// This estimate is conditional on the callback graph remaining non-recursive.
export function stackBudget(frames: string, symbols: string, role: BoardRole) {
  const known = new Set(["Reset_Handler"]); // assembly, uses no stack
  let total = 0, cFrames = 0, handlers = 0, maxFrame = 0;
  for (const [, bytes, names] of frames.matchAll(/^ *([0-9]+) +(.+)$/gm)) {
    const size = Number(bytes);
    for (const name of names.split(", ")) known.add(name);
    total += size;
    maxFrame = Math.max(maxFrame, size);
    if (names !== "firmware" && !names.startsWith("dl_")) cFrames += size;
    if (/_IRQHandler$|^(Fault_Handler|fail|dp_usb_power_irq|__NVIC_SystemReset)$/.test(names))
      handlers += size;
  }
  for (const [, fn] of symbols.matchAll(/^\s*\d+:\s+[\da-fA-F]+\s+\d+\s+FUNC\s+\S+\s+\S+\s+\d+\s+(\S+)/gm)) {
    check(known.has(fn), "Missing .stack_sizes entry for " + fn);
  }
  check(known.has("firmware") && maxFrame > 0, "Missing firmware stack metadata");
  const estimate = total + (role === "dongle" ? cFrames : 0) + handlers + 8 * 108;
  check(estimate <= STACK_BYTES * 3 / 4, "Less than 25% estimated stack headroom");
  return { maxFrame, estimate };
}

function check(ok: unknown, detail: string): asserts ok {
  if (!ok) throw Error(detail);
}

// Verify actual ELF program headers, not just linker symbols. A linker can
// include the file headers in a LOAD segment below the first output section.
export function checkImage(elf: Buffer, image: Buffer, role: BoardRole, nm: string) {
  check(elf.readUInt32LE(0) === 0x464c457f && elf[4] === 1 && elf[5] === 1 &&
    elf.readUInt16LE(16) === 2 && elf.readUInt16LE(18) === 40 &&
    (elf.readUInt32LE(36) & 0xff000600) === 0x05000400, "need little-endian ELF32/ARM EABI5 hard-float");
  const symbols = new Map<string, number>();
  for (const [, value, name] of nm.matchAll(/^([\da-fA-F]+) \w (\S+)$/gm)) {
    check(!/^(?:malloc|calloc|realloc|free|__atomic_.*_8|__aeabi_[ul]*divmod|__libc_.*)$/.test(name),
      "Unexpected runtime symbol " + name);
    symbols.set(name, parseInt(value, 16));
  }
  const symbol = (name: string): number => {
    const value = symbols.get(name);
    check(value !== undefined, "Missing " + name);
    return value;
  };
  const expected = new Map<number, string>([
    [1, "Reset_Handler"], [16, "CLOCK_POWER_IRQHandler"], [17, "RADIO_IRQHandler"],
    [22, "GPIOTE_IRQHandler"], [29, "RNG_IRQHandler"], [33, "RTC1_IRQHandler"],
  ]);
  if (role === "dongle") expected.set(55, "USBD_IRQHandler");
  const reserved = new Set([7, 8, 9, 10, 13]);
  for (let i = 1; i < 64; ++i) {
    const address = reserved.has(i) ? 0 : symbol(expected.get(i) ?? "Fault_Handler") | 1;
    check(image.readUInt32LE(i * 4) === address, "Invalid vector " + i);
  }
  check(image.readUInt32LE(0) === RAM_END && symbol("__stack_top") === RAM_END &&
    symbol("__stack_limit") === RAM_END - STACK_BYTES, "Invalid stack reservation");
  check(elf.readUInt32LE(24) === image.readUInt32LE(4), "Entry point differs from reset vector");
  const end = symbol("__flash_end");
  check(end === APP_START + image.byteLength && end <= APP_END,
    role + " invalid Flash extent, symbol " + end + ", BIN " + (APP_START + image.byteLength));
  check(symbol("__data_start") === RAM_START && symbol("__ram_end") <= RETAINED_START &&
    symbol("fault") === RETAINED_START,
    "RAM outside application region");
  const count = elf.readUInt16LE(44);
  const step = elf.readUInt16LE(42);
  check(step === 32 && count > 0 && count <= 12, "Invalid program headers");
  const reconstructed = Buffer.alloc(image.length);
  let flash = APP_START, ram = RAM_START, code = false, stack = false, retained = false;
  for (let i = 0; i < count; ++i) {
    const off = elf.readUInt32LE(28) + i * step;
    const word = (field: number) => elf.readUInt32LE(off + field * 4);
    if (word(0) !== 1) continue;
    const offset = word(1), virt = word(2), phys = word(3), size = word(4), mem = word(5), flags = word(6);
    check(size <= mem && offset + size <= elf.length, "Malformed LOAD");
    if (size) {
      check(phys >= flash && phys + size <= end, "LOAD outside Flash or overlapping");
      elf.copy(reconstructed, phys - APP_START, offset, offset + size);
      flash = phys + size;
    }
    if (virt < RAM_START) {
      check(!code && virt === APP_START && phys === virt && flags === 5 && mem === size,
        "Expected a single read-only application code LOAD");
      code = true;
    } else {
      check(flags === 6 && virt >= ram && virt + mem <= RAM_END, "Invalid RAM LOAD");
      if (virt === RAM_END - STACK_BYTES) {
        check(size === 0 && mem === STACK_BYTES, "Invalid stack LOAD");
        stack = true;
      } else if (virt === RETAINED_START) {
        check(size === 0 && mem === RETAINED_BYTES, "Invalid fault marker LOAD");
        retained = true;
      } else {
        check(virt + mem <= symbol("__ram_end"), "Static RAM overlaps stack");
      }
      ram = virt + mem;
    }
  }
  check(retained, "Missing retained RAM");
  check(code && stack && flash === end && reconstructed.equals(image), "ELF and BIN differ");
  const uf2 = packUf2(image);
  const decoded = Buffer.from(unpackUf2(uf2));
  check(decoded.subarray(0, image.length).equals(image) &&
    decoded.subarray(image.length).every(b => b === 0), "UF2 and BIN differ");
  return { uf2, flash: image.length, ram: symbol("__ram_end") - RAM_START + RETAINED_BYTES, stack: STACK_BYTES };
}

// Intel HEX may use either segment records or linear address records.
export function checkHex(text: string, image: Buffer) {
  let base = 0, offset = 0, eof = false;
  for (const line of text.trim().split(/\r?\n/)) {
    check(!eof && /^:(?:[\da-fA-F]{2})+$/.test(line), "Invalid Intel HEX record");
    const bytes = Buffer.from(line.slice(1), "hex");
    check(bytes.length === bytes[0] + 5 && (bytes.reduce((a, b) => a + b, 0) & 255) === 0,
      "Intel HEX length or checksum");
    const data = bytes.subarray(4, -1), addr = bytes.readUInt16BE(1);
    switch (bytes[3]) {
      case 0:
        // llvm-objcopy omits zero alignment padding between sections.
        const index = base + addr - APP_START;
        check(index >= offset && index + data.length <= image.length &&
          image.subarray(offset, index).every(b => b === 0) &&
          image.subarray(index, index + data.length).equals(data), "HEX and BIN differ");
        offset = index + data.length;
        break;
      case 1:
        check(!addr && !data.length, "Invalid EOF");
        eof = true;
        break;
      case 2:
      case 4:
        check(!addr && data.length === 2, "Invalid HEX base");
        base = data.readUInt16BE(0) * (bytes[3] === 2 ? 16 : 65536);
        break;
      case 3:
      case 5:
        check(!addr && data.length === 4, "Invalid HEX entry");
        const entry = bytes[3] === 3 ? data.readUInt16BE(0) * 16 + data.readUInt16BE(2) : data.readUInt32BE(0);
        check(entry === image.readUInt32LE(4), "Incorrect HEX entry point");
        break;
      default: throw Error("Unexpected Intel HEX record");
    }
  }
  check(eof && offset === image.length, "Truncated Intel HEX");
}

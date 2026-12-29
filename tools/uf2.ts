export const APP_START = 0x27000;
export const APP_END = 0xea000;
export const FAMILY = 0xada52840;

const BLOCK_SIZE = 512;
const HEADER_SIZE = 32;
const PAYLOAD_SIZE = 256;
const MAGIC_END_OFFSET = 508;

const UF2_MAGIC_START0 = 0x0a324655;
const UF2_MAGIC_START1 = 0x9e5d5157;
const UF2_MAGIC_END = 0x0ab16f30;
const UF2_FLAG_FAMILY_ID = 0x00002000;

const MAX_APP_SIZE = APP_END - APP_START;
const MAX_BLOCKS = MAX_APP_SIZE / PAYLOAD_SIZE;

const SRAM_START = 0x20000000;
const SRAM_END = 0x20040000;

const EXPECTED_MODEL = "Seeed XIAO nRF52840";
const EXPECTED_SOFTDEVICE = "S140 7.3.0";
const FACTORY_SOFTDEVICE = "S140 version 7.3.0";
const SENSE_BOARD_ID = "Seeed_XIAO_nRF52840_Sense";
const ALLOWED_BOARD_IDS = new Set([
  "Seeed_XIAO_nRF52840",
  "nRF52840-SeeedXiao-v1",
]);

function hex32(value: number): string {
  return `0x${(value >>> 0).toString(16).padStart(8, "0")}`;
}

function validateApplication(image: Uint8Array): void {
  const imageSize = image.byteLength;
  if (imageSize < 8) {
    throw new Error(`App image too small for vector table: ${imageSize} bytes`);
  }
  const view = new DataView(image.buffer, image.byteOffset, image.byteLength);
  const msp = view.getUint32(0, true);
  const reset = view.getUint32(4, true);

  // APP_ASKS_FOR_SINGLE_TAP_RESET in the Seeed/Adafruit bootloader
  // checks this word in the image before transferring control to it.
  if (imageSize >= 0x204 && view.getUint32(0x200, true) === 0x87eeb07c) {
    throw new Error("App requests single-tap Reset at offset 0x200");
  }

  if (msp <= SRAM_START || msp > SRAM_END || (msp & 7) !== 0) {
    throw new Error(
      `Invalid initial MSP ${hex32(msp)}: must be 8-byte aligned within (${hex32(SRAM_START)}, ${hex32(SRAM_END)}]`,
    );
  }

  if ((reset & 1) === 0) {
    throw new Error(`Invalid Reset_Handler ${hex32(reset)}: Thumb bit not set`);
  }

  const resetAddr = reset - 1;
  const appLimit = APP_START + imageSize;
  if (resetAddr < APP_START + 8 || resetAddr + 2 > appLimit) {
    throw new Error(
      `Invalid Reset_Handler ${hex32(reset)}: target ${hex32(resetAddr)} outside valid app code [${hex32(APP_START + 8)}, ${hex32(appLimit)})`,
    );
  }
}

export function packUf2(image: Uint8Array): Uint8Array {
  if (image.byteLength === 0) {
    throw new Error("App image is empty");
  }
  if (image.byteLength > MAX_APP_SIZE) {
    throw new Error(
      `App image size ${image.byteLength} exceeds max ${MAX_APP_SIZE} bytes`,
    );
  }

  validateApplication(image);

  const numBlocks = Math.ceil(image.byteLength / PAYLOAD_SIZE);
  const out = new Uint8Array(numBlocks * BLOCK_SIZE);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

  for (let i = 0; i < numBlocks; i++) {
    const blockOff = i * BLOCK_SIZE;
    const srcStart = i * PAYLOAD_SIZE;
    const srcEnd = Math.min(srcStart + PAYLOAD_SIZE, image.byteLength);

    view.setUint32(blockOff + 0, UF2_MAGIC_START0, true);
    view.setUint32(blockOff + 4, UF2_MAGIC_START1, true);
    view.setUint32(blockOff + 8, UF2_FLAG_FAMILY_ID, true);
    view.setUint32(blockOff + 12, APP_START + srcStart, true);
    view.setUint32(blockOff + 16, PAYLOAD_SIZE, true);
    view.setUint32(blockOff + 20, i, true);
    view.setUint32(blockOff + 24, numBlocks, true);
    view.setUint32(blockOff + 28, FAMILY, true);
    out.set(image.subarray(srcStart, srcEnd), blockOff + HEADER_SIZE);
    view.setUint32(blockOff + MAGIC_END_OFFSET, UF2_MAGIC_END, true);
  }

  return out;
}

export function unpackUf2(data: Uint8Array): Uint8Array {
  if (data.byteLength === 0) {
    throw new Error("UF2 data is empty");
  }
  if (data.byteLength % BLOCK_SIZE !== 0) {
    throw new Error(
      `UF2 size ${data.byteLength} is not a multiple of ${BLOCK_SIZE} bytes`,
    );
  }

  const numBlocks = data.byteLength / BLOCK_SIZE;
  if (numBlocks > MAX_BLOCKS) {
    throw new Error(
      `UF2 block count ${numBlocks} exceeds max ${MAX_BLOCKS} blocks`,
    );
  }

  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const out = new Uint8Array(numBlocks * PAYLOAD_SIZE);

  for (let i = 0; i < numBlocks; i++) {
    const off = i * BLOCK_SIZE;
    const magic0 = view.getUint32(off + 0, true);
    const magic1 = view.getUint32(off + 4, true);
    const magicEnd = view.getUint32(off + MAGIC_END_OFFSET, true);

    if (
      magic0 !== UF2_MAGIC_START0 ||
      magic1 !== UF2_MAGIC_START1 ||
      magicEnd !== UF2_MAGIC_END
    ) {
      throw new Error(`Invalid UF2 magic at block ${i}`);
    }

    const flags = view.getUint32(off + 8, true);
    if (flags !== UF2_FLAG_FAMILY_ID) {
      throw new Error(
        `Invalid UF2 flags ${hex32(flags)} at block ${i}: expected ${hex32(UF2_FLAG_FAMILY_ID)}`,
      );
    }

    const familyId = view.getUint32(off + 28, true);
    if (familyId !== FAMILY) {
      throw new Error(
        `Invalid UF2 family ${hex32(familyId)} at block ${i}: expected ${hex32(FAMILY)}`,
      );
    }

    const payloadSize = view.getUint32(off + 16, true);
    if (payloadSize !== PAYLOAD_SIZE) {
      throw new Error(
        `Invalid UF2 payload size ${payloadSize} at block ${i}: expected ${PAYLOAD_SIZE}`,
      );
    }

    const blockNo = view.getUint32(off + 20, true);
    const blockCount = view.getUint32(off + 24, true);
    if (blockCount !== numBlocks) {
      throw new Error(
        `Invalid UF2 block count ${blockCount} at block ${i}: expected ${numBlocks}`,
      );
    }
    if (blockNo !== i) {
      throw new Error(`Invalid UF2 block number ${blockNo}: expected ${i}`);
    }

    const addr = view.getUint32(off + 12, true);
    if ((addr & (PAYLOAD_SIZE - 1)) !== 0) {
      throw new Error(
        `Unaligned UF2 target address ${hex32(addr)} at block ${i}`,
      );
    }
    if (addr < APP_START || addr + payloadSize > APP_END) {
      throw new Error(
        `UF2 target address ${hex32(addr)} at block ${i} outside [${hex32(APP_START)}, ${hex32(APP_END)})`,
      );
    }

    const expectedAddr = APP_START + i * PAYLOAD_SIZE;
    if (addr !== expectedAddr) {
      throw new Error(
        `Non-sequential UF2 address ${hex32(addr)} at block ${i}: expected ${hex32(expectedAddr)}`,
      );
    }

    out.set(
      data.subarray(off + HEADER_SIZE, off + HEADER_SIZE + PAYLOAD_SIZE),
      i * PAYLOAD_SIZE,
    );
  }

  validateApplication(out);
  return out;
}

export function checkBootInfo(text: string): "xiao" | "xiao-sense" {
  const lines = text.split(/\r?\n/);
  while (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }

  if (lines.length === 0) {
    throw new Error("INFO_UF2.TXT is empty");
  }

  const header = lines[0]!;
  if (!/^UF2 Bootloader(?: [^\r]*\S)?$/.test(header)) {
    throw new Error(`Invalid INFO_UF2.TXT header: ${JSON.stringify(header)}`);
  }

  const fields = new Map<string, string>();
  const seenLower = new Set<string>();

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    const match = /^([A-Za-z0-9-]+): ([^\r]*)$/.exec(line);
    if (!match) {
      throw new Error(
        `Malformed INFO_UF2.TXT line ${i + 1}: ${JSON.stringify(line)}`,
      );
    }

    const key = match[1]!;
    const value = match[2]!;
    const lowerKey = key.toLowerCase();
    if (seenLower.has(lowerKey)) {
      throw new Error(`Duplicate INFO_UF2.TXT field: ${key}`);
    }
    seenLower.add(lowerKey);
    fields.set(key, value);
  }

  const model = fields.get("Model");
  if (model !== EXPECTED_MODEL) {
    throw new Error(
      `Unsupported Model ${JSON.stringify(model)}: expected ${JSON.stringify(EXPECTED_MODEL)}`,
    );
  }

  const boardId = fields.get("Board-ID");
  const softDevice = fields.get("SoftDevice");
  if (boardId === SENSE_BOARD_ID) {
    // The factory Sense loader reports the same Model as the base XIAO.
    // Both halves and the dongle have identical loader metadata. It cannot
    // distinguish their roles. Keep the profile specific to the tested build.
    if (!/^UF2 Bootloader 0\.6\.1(?: |$)/.test(header) ||
        fields.get("Date") !== "Nov 12 2021" || softDevice !== FACTORY_SOFTDEVICE) {
      throw new Error("Unverified XIAO Sense bootloader or SoftDevice");
    }
    return "xiao-sense";
  }
  if (boardId === undefined || !ALLOWED_BOARD_IDS.has(boardId)) {
    throw new Error(`Unsupported Board-ID ${JSON.stringify(boardId)}`);
  }

  if (softDevice !== EXPECTED_SOFTDEVICE && softDevice !== FACTORY_SOFTDEVICE) {
    throw new Error(
      `Unsupported SoftDevice ${JSON.stringify(softDevice)}: expected ${JSON.stringify(EXPECTED_SOFTDEVICE)}`,
    );
  }
  return "xiao";
}

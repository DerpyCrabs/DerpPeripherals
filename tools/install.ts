import fs, {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  writeSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { APP_START, checkBootInfo, unpackUf2 } from "./uf2.ts";

export type InstallMode = "flash" | "restore";
export type BoardRole = "left" | "right" | "dongle";

export const VALID_MODES: readonly InstallMode[] = ["flash", "restore"];
export const VALID_ROLES: readonly BoardRole[] = ["left", "right", "dongle"];

const UF2_BLOCK_SIZE = 512;
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_UF2_BYTES = 2 * 1024 * 1024;
const MAX_INFO_UF2_BYTES = 64 * 1024;
const SHA256_RE = /^[0-9a-f]{64}$/;
const FAT_FSTYPES = new Set(["vfat", "fat", "fat16", "fat32", "msdos"]);

export interface CliArgs {
  mode: InstallMode;
  role: BoardRole;
  write: boolean;
}

export interface Manifest {
  left: string;
  right: string;
  dongle: string;
}

export interface LsblkDevice {
  name?: string | null;
  path?: string | null;
  type?: string | null;
  tran?: string | null;
  rm?: boolean | number | string | null;
  ro?: boolean | number | string | null;
  fstype?: string | null;
  label?: string | null;
  mountpoint?: string | null;
  mountpoints?: Array<string | null> | null;
  children?: LsblkDevice[] | null;
}

export interface LsblkOutput {
  blockdevices?: LsblkDevice[];
}

export interface VerifiedArtifact {
  mode: InstallMode;
  role: BoardRole;
  manifestPath: string;
  imagePath: string;
  sha256: string;
  bytes: Uint8Array;
  blockCount: number;
  payloadBytes: number;
}

export interface VerifiedDevice {
  devicePath: string;
  mountpoint: string;
  fstype: string;
  label: string | null;
  devId: number;
  infoText: string;
}

export interface InstallResult {
  mode: InstallMode;
  role: BoardRole;
  write: boolean;
  written: boolean;
  artifact: {
    manifestPath: string;
    imagePath: string;
    sha256: string;
    byteLength: number;
    blockCount: number;
    payloadBytes: number;
  };
  device: {
    devicePath: string;
    mountpoint: string;
    fstype: string;
    label: string | null;
    infoText: string;
  };
  targetPath: string;
}

export interface InstallDeps {
  rootDir?: string;
  platform?: NodeJS.Platform;
  listBlockDevices?: () => LsblkOutput;
}

export function usage(): string {
  return [
    "Usage: bun tools/install.ts <flash|restore> <left|right|dongle> [--write]",
    "",
    "Dry-run by default. Pass --write to copy the verified UF2 image to the",
    "single mounted Seeed XIAO nRF52840 USB FAT bootloader drive.",
  ].join("\n");
}

export function parseArgs(argv: readonly string[]): CliArgs {
  const positionals: string[] = [];
  let write = false;

  for (const arg of argv) {
    if (arg === "--write") {
      if (write) {
        throw new Error("Duplicate --write flag");
      }
      write = true;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }

  if (positionals.length !== 2) {
    throw new Error(
      `Expected 2 positional arguments (<flash|restore> <left|right|dongle>), got ${positionals.length}`,
    );
  }

  const [rawMode, rawRole] = positionals;
  if (rawMode !== "flash" && rawMode !== "restore") {
    throw new Error(
      `Invalid mode ${JSON.stringify(rawMode)}: expected "flash" or "restore"`,
    );
  }
  if (rawRole !== "left" && rawRole !== "right" && rawRole !== "dongle") {
    throw new Error(
      `Invalid role ${JSON.stringify(rawRole)}: expected "left", "right", or "dongle"`,
    );
  }

  return { mode: rawMode, role: rawRole, write };
}

export function sha256Hex(data: Uint8Array): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(data);
  return hasher.digest("hex");
}

function readAllFromFd(fd: number, maxBytes: number, label: string): Uint8Array {
  const st = fstatSync(fd);
  if (!st.isFile()) {
    throw new Error(`${label} is not a regular file`);
  }
  if (st.size > maxBytes) {
    throw new Error(`${label} exceeds size limit (${st.size} > ${maxBytes} bytes)`);
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  const buf = new Uint8Array(Math.min(Math.max(st.size, 4096), 65536));

  while (true) {
    const n = readSync(fd, buf, 0, buf.length, null);
    if (n === 0) break;
    total += n;
    if (total > maxBytes) {
      throw new Error(`${label} exceeds size limit (${total} > ${maxBytes} bytes)`);
    }
    chunks.push(buf.slice(0, n));
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function readSafeRepoFile(
  rootDir: string,
  segments: readonly string[],
  maxBytes: number,
  label: string,
): { path: string; bytes: Uint8Array } {
  const rootReal = realpathSync(rootDir);
  let current = rootReal;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (!seg || seg === "." || seg === ".." || seg.includes("/") || seg.includes("\\")) {
      throw new Error(`Invalid path segment for ${label}: ${JSON.stringify(seg)}`);
    }
    current = join(current, seg);
    let st;
    try {
      st = lstatSync(current);
    } catch {
      throw new Error(`${label} not found: ${current}`);
    }
    if (st.isSymbolicLink()) {
      throw new Error(`Path spoofing rejected: symlink in ${label} path at ${current}`);
    }
    if (i < segments.length - 1 && !st.isDirectory()) {
      throw new Error(`Expected directory in ${label} path at ${current}`);
    }
  }

  const canonical = realpathSync(current);
  if (canonical !== current) {
    throw new Error(`Path spoofing rejected: canonical path mismatch for ${label}`);
  }

  const fd = openSync(current, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  try {
    const bytes = readAllFromFd(fd, maxBytes, label);
    return { path: current, bytes };
  } finally {
    closeSync(fd);
  }
}

export function parseManifest(rawText: string, sourceLabel: string): Manifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(
      `Invalid JSON in ${sourceLabel}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${sourceLabel} must be a JSON object`);
  }

  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record);
  const allowed = new Set<string>(VALID_ROLES);
  for (const key of keys) {
    if (!allowed.has(key)) {
      throw new Error(`Unexpected key ${JSON.stringify(key)} in ${sourceLabel}`);
    }
  }

  for (const role of VALID_ROLES) {
    const value = record[role];
    if (typeof value !== "string" || !SHA256_RE.test(value)) {
      throw new Error(
        `Invalid SHA256 digest for role ${JSON.stringify(role)} in ${sourceLabel}`,
      );
    }
  }

  return {
    left: record.left as string,
    right: record.right as string,
    dongle: record.dongle as string,
  };
}

export function loadVerifiedArtifact(
  rootDir: string,
  mode: InstallMode,
  role: BoardRole,
): VerifiedArtifact {
  return readArtifact(rootDir, mode, role, rootDir, mode === "flash" ? ["build"] : [".local", "recovery"]);
}

export function readRecoverySet(rootDir: string, directory: string): VerifiedArtifact[] {
  return VALID_ROLES.map(role => readArtifact(rootDir, "restore", role, directory, []));
}

function readArtifact(
  rootDir: string, mode: InstallMode, role: BoardRole, imageRoot: string, folder: readonly string[],
): VerifiedArtifact {
  const manifestSegments =
    mode === "flash" ? ["build", "manifest.json"] : ["tools", "recovery.json"];
  const imageName = mode === "flash" ? `slimboard_${role}.uf2`
    : `slimboard_${role}-seeeduino_xiao_ble-zmk.uf2`;

  const manifestFile = readSafeRepoFile(
    rootDir,
    manifestSegments,
    MAX_MANIFEST_BYTES,
    "manifest",
  );
  const manifest = parseManifest(
    new TextDecoder("utf-8", { fatal: true }).decode(manifestFile.bytes),
    manifestFile.path,
  );

  const imageFile = readSafeRepoFile(
    imageRoot,
    [...folder, imageName],
    MAX_UF2_BYTES,
    `UF2 image (${mode}/${role})`,
  );

  const expectedHash = manifest[role];
  const actualHash = sha256Hex(imageFile.bytes);
  if (actualHash !== expectedHash) {
    throw new Error(
      `SHA256 mismatch for ${mode}/${role}: expected ${expectedHash}, got ${actualHash}`,
    );
  }

  const payload = unpackUf2(imageFile.bytes);

  return {
    mode,
    role,
    manifestPath: manifestFile.path,
    imagePath: imageFile.path,
    sha256: actualHash,
    bytes: imageFile.bytes,
    blockCount: imageFile.bytes.byteLength / UF2_BLOCK_SIZE,
    payloadBytes: payload.byteLength,
  };
}

function parseBoolFlag(value: boolean | number | string | null | undefined): boolean | null {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    const trimmed = value.trim().toLowerCase();
    if (trimmed === "1" || trimmed === "true") return true;
    if (trimmed === "0" || trimmed === "false") return false;
  }
  return null;
}

interface FlatBlockDevice {
  devicePath: string;
  tran: string | null;
  rm: boolean | null;
  ro: boolean | null;
  fstype: string | null;
  label: string | null;
  mountpoints: string[];
}

function collectMountpoints(dev: LsblkDevice): string[] {
  const raw: string[] = [];
  if (Array.isArray(dev.mountpoints)) {
    for (const mp of dev.mountpoints) {
      if (typeof mp === "string" && mp.length > 0 && mp !== "[SWAP]") {
        raw.push(mp);
      }
    }
  }
  if (
    typeof dev.mountpoint === "string" &&
    dev.mountpoint.length > 0 &&
    dev.mountpoint !== "[SWAP]"
  ) {
    raw.push(dev.mountpoint);
  }
  return Array.from(new Set(raw));
}

function flattenLsblk(
  devices: readonly LsblkDevice[],
  inherited: { tran: string | null; rm: boolean | null } = { tran: null, rm: null },
): FlatBlockDevice[] {
  const result: FlatBlockDevice[] = [];

  for (const dev of devices) {
    const tran =
      typeof dev.tran === "string" && dev.tran.trim().length > 0
        ? dev.tran.trim().toLowerCase()
        : inherited.tran;
    const rm = parseBoolFlag(dev.rm) ?? inherited.rm;
    const ro = parseBoolFlag(dev.ro);
    const fstype =
      typeof dev.fstype === "string" && dev.fstype.trim().length > 0
        ? dev.fstype.trim().toLowerCase()
        : null;
    const label =
      typeof dev.label === "string" && dev.label.length > 0 ? dev.label : null;
    const devicePath =
      typeof dev.path === "string" && dev.path.length > 0
        ? dev.path
        : typeof dev.name === "string" && dev.name.length > 0
          ? dev.name
          : "";
    const mountpoints = collectMountpoints(dev);

    result.push({
      devicePath,
      tran,
      rm,
      ro,
      fstype,
      label,
      mountpoints,
    });

    if (Array.isArray(dev.children) && dev.children.length > 0) {
      result.push(...flattenLsblk(dev.children, { tran, rm }));
    }
  }

  return result;
}

export function runLsblk(): LsblkOutput {
  const proc = Bun.spawnSync(
    [
      "lsblk",
      "--json",
      "--paths",
      "--output",
      "NAME,PATH,TYPE,TRAN,RM,RO,FSTYPE,LABEL,MOUNTPOINT,MOUNTPOINTS",
    ],
    {
      stdout: "pipe",
      stderr: "pipe",
    },
  );

  if (proc.exitCode !== 0) {
    const errText = new TextDecoder().decode(proc.stderr).trim();
    throw new Error(
      `lsblk failed with exit code ${proc.exitCode}${errText ? `: ${errText}` : ""}`,
    );
  }

  const outText = new TextDecoder().decode(proc.stdout);
  let parsed: unknown;
  try {
    parsed = JSON.parse(outText);
  } catch (err) {
    throw new Error(
      `Failed to parse lsblk JSON output: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("lsblk JSON output must be an object");
  }

  return parsed as LsblkOutput;
}

function validateMountpointDirectory(mountpoint: string): number {
  if (!isAbsolute(mountpoint)) {
    throw new Error(`Mountpoint must be an absolute path: ${mountpoint}`);
  }
  const normalized = resolve(mountpoint);
  if (normalized === "/") {
    throw new Error("Refusing to use root filesystem '/' as target mountpoint");
  }

  let st;
  try {
    st = lstatSync(normalized);
  } catch {
    throw new Error(`Mountpoint does not exist: ${normalized}`);
  }

  if (st.isSymbolicLink()) {
    throw new Error(`Path spoofing rejected: mountpoint is a symlink: ${normalized}`);
  }
  if (!st.isDirectory()) {
    throw new Error(`Mountpoint is not a directory: ${normalized}`);
  }

  const canonical = realpathSync(normalized);
  if (canonical !== normalized) {
    throw new Error(
      `Path spoofing rejected: mountpoint canonical path mismatch (${normalized} -> ${canonical})`,
    );
  }

  return st.dev;
}

function tryReadInfoUf2(
  mountpoint: string,
  expectedDevId: number,
): { present: false } | { present: true; text: string } {
  const infoPath = join(mountpoint, "INFO_UF2.TXT");
  let st;
  try {
    st = lstatSync(infoPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return { present: false };
    }
    throw err;
  }

  if (st.isSymbolicLink()) {
    throw new Error(`Path spoofing rejected: INFO_UF2.TXT is a symlink at ${infoPath}`);
  }
  if (!st.isFile()) {
    throw new Error(`INFO_UF2.TXT is not a regular file at ${infoPath}`);
  }

  const fd = openSync(infoPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile()) {
      throw new Error(`INFO_UF2.TXT is not a regular file at ${infoPath}`);
    }
    if (fdStat.dev !== expectedDevId) {
      throw new Error(
        `Path spoofing rejected: INFO_UF2.TXT is on a different device than ${mountpoint}`,
      );
    }
    const bytes = readAllFromFd(fd, MAX_INFO_UF2_BYTES, "INFO_UF2.TXT");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return { present: true, text };
  } finally {
    closeSync(fd);
  }
}

export function detectSingleXiaoDevice(lsblk: LsblkOutput, role?: BoardRole): VerifiedDevice {
  if (!Array.isArray(lsblk.blockdevices)) {
    throw new Error("lsblk output missing blockdevices array");
  }

  const flat = flattenLsblk(lsblk.blockdevices);
  const validMatches: VerifiedDevice[] = [];
  const rejectedUf2: string[] = [];

  for (const dev of flat) {
    if (dev.tran !== "usb") continue;
    if (dev.rm !== true) continue;
    if (dev.ro !== false) continue;
    if (!dev.fstype || !FAT_FSTYPES.has(dev.fstype)) continue;
    if (dev.mountpoints.length === 0) continue;

    if (dev.mountpoints.length > 1) {
      let hasUf2 = false;
      for (const mp of dev.mountpoints) {
        try {
          const normalizedMp = resolve(mp);
          const mpDevId = validateMountpointDirectory(normalizedMp);
          const info = tryReadInfoUf2(normalizedMp, mpDevId);
          if (info.present) {
            hasUf2 = true;
            break;
          }
        } catch {
          hasUf2 = true;
          break;
        }
      }
      if (hasUf2) {
        rejectedUf2.push(
          `${dev.devicePath || "<unknown>"}: multiple mountpoints (${dev.mountpoints.join(", ")})`,
        );
      }
      continue;
    }

    const mountpoint = resolve(dev.mountpoints[0]!);
    let devId: number;
    try {
      devId = validateMountpointDirectory(mountpoint);
    } catch (err) {
      rejectedUf2.push(
        `${dev.devicePath || mountpoint}: ${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }

    let infoResult: { present: false } | { present: true; text: string };
    try {
      infoResult = tryReadInfoUf2(mountpoint, devId);
    } catch (err) {
      rejectedUf2.push(
        `${dev.devicePath || mountpoint}: ${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }

    if (!infoResult.present) {
      continue;
    }

    try {
      const profile = checkBootInfo(infoResult.text);
      if (profile === "xiao-sense" && (dev.label !== "XIAO-SENSE" || !role || !VALID_ROLES.includes(role))) {
        throw new Error("Verified Sense profile requires an explicit Slimboard role and XIAO-SENSE volume");
      }
    } catch (err) {
      rejectedUf2.push(
        `${dev.devicePath || mountpoint}: ${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }

    validMatches.push({
      devicePath: dev.devicePath || mountpoint,
      mountpoint,
      fstype: dev.fstype,
      label: dev.label,
      devId,
      infoText: infoResult.text,
    });
  }

  if (validMatches.length === 1 && rejectedUf2.length === 0) {
    return validMatches[0]!;
  }

  if (validMatches.length > 1) {
    const list = validMatches
      .map((d) => `${d.devicePath} (${d.mountpoint})`)
      .join(", ");
    throw new Error(
      `Expected exactly 1 matching XIAO UF2 device, found ${validMatches.length}: ${list}`,
    );
  }

  if (validMatches.length === 1 && rejectedUf2.length > 0) {
    throw new Error(
      `Ambiguous USB UF2 devices detected; disconnect other UF2/invalid mounts before proceeding (${rejectedUf2.join("; ")})`,
    );
  }

  if (rejectedUf2.length > 0) {
    throw new Error(
      `No compatible Seeed XIAO nRF52840 UF2 device found (rejected: ${rejectedUf2.join("; ")})`,
    );
  }

  throw new Error(
    "No mounted USB FAT Seeed XIAO nRF52840 UF2 bootloader device found",
  );
}

function assertSameDevice(first: VerifiedDevice, second: VerifiedDevice): void {
  if (
    first.devicePath !== second.devicePath ||
    first.mountpoint !== second.mountpoint ||
    first.devId !== second.devId ||
    first.infoText !== second.infoText
  ) {
    throw new Error(
      `Target device changed between checks (${first.devicePath}@${first.mountpoint} -> ${second.devicePath}@${second.mountpoint}); aborting write`,
    );
  }
}

function writeUf2Safely(
  device: VerifiedDevice,
  targetFilename: string,
  bytes: Uint8Array,
): string {
  if (
    !targetFilename ||
    targetFilename.includes("/") ||
    targetFilename.includes("\\") ||
    targetFilename === "." ||
    targetFilename === ".."
  ) {
    throw new Error(`Invalid target filename: ${JSON.stringify(targetFilename)}`);
  }

  const currentDevId = validateMountpointDirectory(device.mountpoint);
  if (currentDevId !== device.devId) {
    throw new Error(
      `Mountpoint device ID changed for ${device.mountpoint}; aborting write`,
    );
  }

  const targetPath = join(device.mountpoint, targetFilename);
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    fsConstants.O_NOFOLLOW;

  const fd = openSync(targetPath, flags, 0o644);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`Target path is not a regular file: ${targetPath}`);
    }
    if (st.dev !== device.devId) {
      throw new Error(
        `Path spoofing rejected: target file is on a different device than ${device.mountpoint}`,
      );
    }

    let offset = 0;
    while (offset < bytes.byteLength) {
      const written = writeSync(fd, bytes, offset, bytes.byteLength - offset);
      if (written <= 0) {
        throw new Error(`Short write to ${targetPath} at offset ${offset}`);
      }
      offset += written;
    }

    fs.fsyncSync(fd);
  } finally {
    closeSync(fd);
  }

  return targetPath;
}

export function runInstall(
  args: CliArgs,
  deps: InstallDeps = {},
): InstallResult {
  const platform = deps.platform ?? process.platform;
  if (platform !== "linux") {
    throw new Error(
      `Unsupported platform ${JSON.stringify(platform)}: Linux lsblk detection is required`,
    );
  }

  const rootDir = deps.rootDir ?? resolve(import.meta.dir, "..");
  const listBlockDevices = deps.listBlockDevices ?? runLsblk;

  const artifact = loadVerifiedArtifact(rootDir, args.mode, args.role);
  // The dry-run must catch a missing or invalid rescue image too.
  if (args.mode === "flash") loadVerifiedArtifact(rootDir, "restore", args.role);
  const firstDevice = detectSingleXiaoDevice(listBlockDevices(), args.role);
  const targetFilename = `slimboard_${args.role}.uf2`;
  const targetPath = join(firstDevice.mountpoint, targetFilename);

  let written = false;
  if (args.write) {
    const secondDevice = detectSingleXiaoDevice(listBlockDevices(), args.role);
    assertSameDevice(firstDevice, secondDevice);
    try {
      writeUf2Safely(secondDevice, targetFilename, artifact.bytes);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") {
        throw new Error(`Target already exists. Refusing to overwrite ${targetPath}. Check the board and use a fresh UF2 mount.`, { cause: error });
      }
      if (code === "EIO" || code === "ENODEV" || code === "ENXIO" || code === "ESTALE") {
        // The loader may reboot as soon as the last UF2 block is received,
        // before Linux finishes flushing FAT metadata. Never assume success.
        throw new Error(`UF2 write unconfirmed (${code}). Check which USB device reappears before retrying. No automatic retry.`, { cause: error });
      }
      throw error;
    }
    written = true;
  }

  return {
    mode: args.mode,
    role: args.role,
    write: args.write,
    written,
    artifact: {
      manifestPath: artifact.manifestPath,
      imagePath: artifact.imagePath,
      sha256: artifact.sha256,
      byteLength: artifact.bytes.byteLength,
      blockCount: artifact.blockCount,
      payloadBytes: artifact.payloadBytes,
    },
    device: {
      devicePath: firstDevice.devicePath,
      mountpoint: firstDevice.mountpoint,
      fstype: firstDevice.fstype,
      label: firstDevice.label,
      infoText: firstDevice.infoText,
    },
    targetPath,
  };
}

export function formatSummary(result: InstallResult): string {
  const status = result.written ? "COPIED (verify USB restart)" : "DRY-RUN (no changes made)";
  const last = APP_START + result.artifact.payloadBytes - 1;
  return [
    `Status:     ${status}`,
    `Mode:       ${result.mode}`,
    `Role:       ${result.role}`,
    `Image:      ${result.artifact.imagePath}`,
    `SHA256:     ${result.artifact.sha256}`,
    `UF2:        ${result.artifact.byteLength} bytes (${result.artifact.blockCount} blocks, ${result.artifact.payloadBytes} payload bytes)`,
    `App Flash:  0x${APP_START.toString(16)}..0x${last.toString(16)} (inclusive)`,
    ...result.device.infoText.trimEnd().split(/\r?\n/).map(line => "            " + JSON.stringify(line)),
    `Device:     ${result.device.devicePath} (${result.device.fstype}${result.device.label ? `, label=${result.device.label}` : ""})`,
    `Mountpoint: ${result.device.mountpoint}`,
    `Target:     ${result.targetPath}`,
    ...(result.written
      ? []
      : ["", "Confirm the physical board, role and bootloader before authorizing a write."]),
  ].join("\n");
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(usage());
    process.exit(0);
  }

  try {
    const args = parseArgs(argv);
    const result = runInstall(args);
    console.log(formatSummary(result));
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

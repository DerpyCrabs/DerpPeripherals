import { afterEach, describe, expect, spyOn, test } from "bun:test";
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  type LsblkOutput,
  detectSingleXiaoDevice,
  formatSummary,
  loadVerifiedArtifact,
  parseArgs,
  parseManifest,
  runInstall,
  sha256Hex,
} from "./install.ts";
import { APP_START, packUf2 } from "./uf2.ts";
import { recovery } from "./recovery.ts";

const VALID_INFO_SEEED = [
  "UF2 Bootloader 0.6.1-13-g1b1f79c-dirty",
  "Model: Seeed XIAO nRF52840",
  "Board-ID: Seeed_XIAO_nRF52840",
  "SoftDevice: S140 7.3.0",
  "Date: Nov  5 2021",
].join("\r\n") + "\r\n";

const VALID_INFO_ADAFRUIT = [
  "UF2 Bootloader 0.9.0",
  "Model: Seeed XIAO nRF52840",
  "Board-ID: nRF52840-SeeedXiao-v1",
  "SoftDevice: S140 7.3.0",
].join("\n") + "\n";

// INFO_UF2.TXT read from the dongle and left half. The USB product includes
// "Sense", but the Model field in this loader deliberately omits it.
const SENSE_INFO = [
  "UF2 Bootloader 0.6.1 lib/nrfx (v2.0.0) lib/tinyusb (0.10.1-293-gaf8e5a90) lib/uf2 (remotes/origin/configupdate-9-gadbb8c7)",
  "Model: Seeed XIAO nRF52840",
  "Board-ID: Seeed_XIAO_nRF52840_Sense",
  "SoftDevice: S140 version 7.3.0",
  "Date: Nov 12 2021",
].join("\r\n") + "\r\n";

const INVALID_INFO_SENSE = [
  "UF2 Bootloader 0.6.1",
  "Model: Seeed XIAO nRF52840 Sense",
  "Board-ID: Seeed_XIAO_nRF52840_Sense",
  "SoftDevice: S140 7.3.0",
].join("\r\n") + "\r\n";

const tempDirs: string[] = [];

function makeTempDir(prefix = "derp-install-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeSyntheticUf2(seed: number, size = 512): Uint8Array {
  const img = new Uint8Array(size);
  for (let i = 8; i < size; i++) {
    img[i] = (i * 17 + seed * 31) & 0xff;
  }
  const dv = new DataView(img.buffer, img.byteOffset, img.byteLength);
  dv.setUint32(0, 0x20040000, true);
  dv.setUint32(4, (APP_START + 8) | 1, true);
  return packUf2(img);
}

function setupSyntheticRepo(): {
  rootDir: string;
  flashBytes: Record<"left" | "right" | "dongle", Uint8Array>;
  restoreBytes: Record<"left" | "right" | "dongle", Uint8Array>;
} {
  const rootDir = makeTempDir("derp-repo-");
  mkdirSync(join(rootDir, "build"), { recursive: true });
  mkdirSync(join(rootDir, "tools"), { recursive: true });
  mkdirSync(join(rootDir, ".local", "recovery"), { recursive: true });

  const flashBytes = {
    left: makeSyntheticUf2(1, 512),
    right: makeSyntheticUf2(2, 512),
    dongle: makeSyntheticUf2(3, 768),
  };
  const restoreBytes = {
    left: makeSyntheticUf2(11, 512),
    right: makeSyntheticUf2(12, 512),
    dongle: makeSyntheticUf2(13, 768),
  };

  for (const role of ["left", "right", "dongle"] as const) {
    writeFileSync(join(rootDir, "build", `slimboard_${role}.uf2`), flashBytes[role]);
    writeFileSync(
      join(rootDir, ".local", "recovery", `slimboard_${role}-seeeduino_xiao_ble-zmk.uf2`),
      restoreBytes[role],
    );
  }

  writeFileSync(
    join(rootDir, "build", "manifest.json"),
    JSON.stringify(
      {
        left: sha256Hex(flashBytes.left),
        right: sha256Hex(flashBytes.right),
        dongle: sha256Hex(flashBytes.dongle),
      },
      null,
      2,
    ),
  );

  writeFileSync(
    join(rootDir, "tools", "recovery.json"),
    JSON.stringify(
      {
        left: sha256Hex(restoreBytes.left),
        right: sha256Hex(restoreBytes.right),
        dongle: sha256Hex(restoreBytes.dongle),
      },
      null,
      2,
    ),
  );

  return { rootDir, flashBytes, restoreBytes };
}

function makeFakeMount(infoText: string | null): string {
  const dir = makeTempDir("derp-mnt-");
  if (infoText !== null) {
    writeFileSync(join(dir, "INFO_UF2.TXT"), infoText);
  }
  return dir;
}

function makeXiaoLsblk(mountpoint: string, opts?: { partition?: boolean; path?: string }): LsblkOutput {
  if (opts?.partition) {
    return {
      blockdevices: [
        {
          name: "sda",
          path: "/dev/sda",
          type: "disk",
          tran: "usb",
          rm: true,
          ro: false,
          fstype: null,
          mountpoint: null,
          children: [
            {
              name: "sda1",
              path: opts.path ?? "/dev/sda1",
              type: "part",
              tran: null,
              rm: null,
              ro: false,
              fstype: "vfat",
              label: "XIAO-BOOT",
              mountpoint,
              mountpoints: [mountpoint],
            },
          ],
        },
      ],
    };
  }

  return {
    blockdevices: [
      {
        name: "sda",
        path: opts?.path ?? "/dev/sda",
        type: "disk",
        tran: "usb",
        rm: true,
        ro: false,
        fstype: "vfat",
        label: "XIAO-BOOT",
        mountpoint,
        mountpoints: [mountpoint],
      },
    ],
  };
}

describe("parseArgs", () => {
  test("parses flash/restore and roles with dry-run default", () => {
    expect(parseArgs(["flash", "left"])).toEqual({
      mode: "flash",
      role: "left",
      write: false,
    });
    expect(parseArgs(["restore", "dongle", "--write"])).toEqual({
      mode: "restore",
      role: "dongle",
      write: true,
    });
    expect(parseArgs(["--write", "flash", "right"])).toEqual({
      mode: "flash",
      role: "right",
      write: true,
    });
  });

  test("rejects invalid mode, role, extra args, and unknown flags", () => {
    expect(() => parseArgs([])).toThrow("Expected 2 positional arguments");
    expect(() => parseArgs(["flash"])).toThrow("Expected 2 positional arguments");
    expect(() => parseArgs(["flash", "left", "extra"])).toThrow(
      "Expected 2 positional arguments",
    );
    expect(() => parseArgs(["erase", "left"])).toThrow("Invalid mode");
    expect(() => parseArgs(["flash", "settings_reset"])).toThrow("Invalid role");
    expect(() => parseArgs(["flash", "left", "--file", "/tmp/x.uf2"])).toThrow(
      "Unknown option",
    );
    expect(() => parseArgs(["flash", "left", "--write", "--write"])).toThrow(
      "Duplicate --write flag",
    );
  });
});

describe("tools/recovery.json", () => {
  test("is a valid role manifest with 64-char lowercase hex digests", () => {
    const recoveryPath = resolve(import.meta.dir, "recovery.json");
    const raw = readFileSync(recoveryPath, "utf-8");
    const manifest = parseManifest(raw, recoveryPath);
    expect(Object.keys(manifest).sort()).toEqual(["dongle", "left", "right"]);
  });
});

describe("loadVerifiedArtifact", () => {
  test("loads and validates flash and restore artifacts", () => {
    const { rootDir, flashBytes, restoreBytes } = setupSyntheticRepo();

    const flashLeft = loadVerifiedArtifact(rootDir, "flash", "left");
    expect(flashLeft.bytes).toEqual(flashBytes.left);
    expect(flashLeft.sha256).toBe(sha256Hex(flashBytes.left));
    expect(flashLeft.blockCount).toBe(2);

    const restoreDongle = loadVerifiedArtifact(rootDir, "restore", "dongle");
    expect(restoreDongle.bytes).toEqual(restoreBytes.dongle);
    expect(restoreDongle.sha256).toBe(sha256Hex(restoreBytes.dongle));
    expect(restoreDongle.blockCount).toBe(3);
  });

  test("rejects SHA256 mismatch and swapped role images", () => {
    const { rootDir, flashBytes } = setupSyntheticRepo();
    writeFileSync(join(rootDir, "build", "slimboard_left.uf2"), flashBytes.right);

    expect(() => loadVerifiedArtifact(rootDir, "flash", "left")).toThrow(
      "SHA256 mismatch",
    );
  });

  test("rejects invalid UF2 even when manifest hash matches", () => {
    const { rootDir, flashBytes } = setupSyntheticRepo();
    const badUf2 = flashBytes.left.slice();
    const dv = new DataView(badUf2.buffer, badUf2.byteOffset, badUf2.byteLength);
    dv.setUint32(12, 0x26000, true); // below APP_START

    writeFileSync(join(rootDir, "build", "slimboard_left.uf2"), badUf2);
    writeFileSync(
      join(rootDir, "build", "manifest.json"),
      JSON.stringify({
        left: sha256Hex(badUf2),
        right: sha256Hex(flashBytes.right),
        dongle: sha256Hex(flashBytes.dongle),
      }),
    );

    expect(() => loadVerifiedArtifact(rootDir, "flash", "left")).toThrow(
      "outside [0x00027000, 0x000ea000)",
    );
  });

  test("rejects symlinked UF2 file, manifest, or parent directory (path spoofing)", () => {
    const { rootDir, flashBytes } = setupSyntheticRepo();
    const outsideDir = makeTempDir("derp-outside-");
    const outsideFile = join(outsideDir, "evil.uf2");
    writeFileSync(outsideFile, flashBytes.left);

    rmSync(join(rootDir, "build", "slimboard_left.uf2"));
    symlinkSync(outsideFile, join(rootDir, "build", "slimboard_left.uf2"));
    expect(() => loadVerifiedArtifact(rootDir, "flash", "left")).toThrow(
      "Path spoofing rejected",
    );

    const { rootDir: rootDir2 } = setupSyntheticRepo();
    const outsideBuild = makeTempDir("derp-outside-build-");
    rmSync(join(rootDir2, "build"), { recursive: true, force: true });
    symlinkSync(outsideBuild, join(rootDir2, "build"));
    expect(() => loadVerifiedArtifact(rootDir2, "flash", "left")).toThrow(
      "Path spoofing rejected",
    );
  });

  test("rejects malformed manifests", () => {
    expect(() => parseManifest("[]", "m")).toThrow("must be a JSON object");
    expect(() =>
      parseManifest(JSON.stringify({ left: "abc", right: "def", dongle: "ghi" }), "m"),
    ).toThrow("Invalid SHA256");
    expect(() =>
      parseManifest(
        JSON.stringify({
          left: "a".repeat(64),
          right: "b".repeat(64),
          dongle: "c".repeat(64),
          settings_reset: "d".repeat(64),
        }),
        "m",
      ),
    ).toThrow("Unexpected key");
  });
});

describe("detectSingleXiaoDevice", () => {
  test("detects single USB FAT superfloppy XIAO device (Seeed and Adafruit Board-IDs)", () => {
    const mntSeeed = makeFakeMount(VALID_INFO_SEEED);
    const dev1 = detectSingleXiaoDevice(makeXiaoLsblk(mntSeeed));
    expect(dev1.devicePath).toBe("/dev/sda");
    expect(dev1.mountpoint).toBe(mntSeeed);
    expect(dev1.fstype).toBe("vfat");

    const mntAdafruit = makeFakeMount(VALID_INFO_ADAFRUIT);
    const dev2 = detectSingleXiaoDevice(makeXiaoLsblk(mntAdafruit, { partition: true }));
    expect(dev2.devicePath).toBe("/dev/sda1");
    expect(dev2.mountpoint).toBe(mntAdafruit);
  });

  test("ignores non-USB, non-removable, read-only, non-FAT, and non-UF2 USB drives", () => {
    const xiaoMnt = makeFakeMount(VALID_INFO_SEEED);
    const plainUsbMnt = makeFakeMount(null);
    const nvmeMnt = makeFakeMount(VALID_INFO_SEEED);
    const roMnt = makeFakeMount(VALID_INFO_SEEED);

    const lsblk: LsblkOutput = {
      blockdevices: [
        {
          name: "nvme0n1",
          path: "/dev/nvme0n1",
          type: "disk",
          tran: "nvme",
          rm: false,
          ro: false,
          fstype: "vfat",
          mountpoint: nvmeMnt,
        },
        {
          name: "sdb",
          path: "/dev/sdb",
          type: "disk",
          tran: "usb",
          rm: true,
          ro: false,
          fstype: "vfat",
          label: "USBSTICK",
          mountpoint: plainUsbMnt,
        },
        {
          name: "sdc",
          path: "/dev/sdc",
          type: "disk",
          tran: "usb",
          rm: true,
          ro: true,
          fstype: "vfat",
          mountpoint: roMnt,
        },
        {
          name: "sdd",
          path: "/dev/sdd",
          type: "disk",
          tran: "usb",
          rm: true,
          ro: false,
          fstype: "ext4",
          mountpoint: nvmeMnt,
        },
        {
          name: "sde",
          path: "/dev/sde",
          type: "disk",
          tran: "usb",
          rm: true,
          ro: false,
          fstype: "vfat",
          label: "XIAO-BOOT",
          mountpoint: xiaoMnt,
        },
      ],
    };

    const dev = detectSingleXiaoDevice(lsblk);
    expect(dev.devicePath).toBe("/dev/sde");
    expect(dev.mountpoint).toBe(xiaoMnt);
  });

  test("rejects 0 devices, 2 XIAO devices, incompatible UF2, and mixed valid+invalid UF2", () => {
    expect(() => detectSingleXiaoDevice({ blockdevices: [] })).toThrow(
      "No mounted USB FAT Seeed XIAO nRF52840 UF2 bootloader device found",
    );

    const mnt1 = makeFakeMount(VALID_INFO_SEEED);
    const mnt2 = makeFakeMount(VALID_INFO_ADAFRUIT);
    const twoValid: LsblkOutput = {
      blockdevices: [
        ...makeXiaoLsblk(mnt1, { path: "/dev/sda" }).blockdevices!,
        ...makeXiaoLsblk(mnt2, { path: "/dev/sdb" }).blockdevices!,
      ],
    };
    expect(() => detectSingleXiaoDevice(twoValid)).toThrow(
      "Expected exactly 1 matching XIAO UF2 device, found 2",
    );

    const mntSense = makeFakeMount(INVALID_INFO_SENSE);
    expect(() => detectSingleXiaoDevice(makeXiaoLsblk(mntSense))).toThrow(
      "Unsupported Model",
    );

    const mixed: LsblkOutput = {
      blockdevices: [
        ...makeXiaoLsblk(mnt1, { path: "/dev/sda" }).blockdevices!,
        ...makeXiaoLsblk(mntSense, { path: "/dev/sdb" }).blockdevices!,
      ],
    };
    expect(() => detectSingleXiaoDevice(mixed)).toThrow("Ambiguous USB UF2 devices");
  });

  test("rejects symlinked mountpoint, symlinked INFO_UF2.TXT, and root mountpoint", () => {
    const realMnt = makeFakeMount(VALID_INFO_SEEED);
    const linkParent = makeTempDir("derp-link-");
    const linkMnt = join(linkParent, "fake-mnt");
    symlinkSync(realMnt, linkMnt);

    expect(() => detectSingleXiaoDevice(makeXiaoLsblk(linkMnt))).toThrow(
      "Path spoofing rejected",
    );

    const mntWithSymInfo = makeFakeMount(null);
    const realInfo = join(linkParent, "REAL_INFO.TXT");
    writeFileSync(realInfo, VALID_INFO_SEEED);
    symlinkSync(realInfo, join(mntWithSymInfo, "INFO_UF2.TXT"));

    expect(() => detectSingleXiaoDevice(makeXiaoLsblk(mntWithSymInfo))).toThrow(
      "Path spoofing rejected",
    );

    expect(() => detectSingleXiaoDevice(makeXiaoLsblk("/"))).toThrow(
      "Refusing to use root filesystem",
    );
  });
});

describe("runInstall", () => {
  test("factory Sense installation and recovery require the verified volume and an explicit Slimboard role", () => {
    const { rootDir } = setupSyntheticRepo();
    const mount = makeFakeMount(SENSE_INFO);
    const lsblk = makeXiaoLsblk(mount);
    const deps = { rootDir, listBlockDevices: () => lsblk };
    const action = { mode: "flash", role: "dongle", write: false } as const;
    for (const role of ["dongle", "left", "right"] as const) {
      expect(() => runInstall({ ...action, role, write: true }, deps)).toThrow(/XIAO-SENSE volume/);
      expect(existsSync(join(mount, `slimboard_${role}.uf2`))).toBe(false);
    }
    lsblk.blockdevices![0]!.label = "XIAO-SENSE";
    expect(() => detectSingleXiaoDevice(lsblk)).toThrow(/explicit Slimboard role/);
    for (const mode of ["flash", "restore"] as const) {
      for (const role of ["dongle", "left", "right"] as const) {
        const preflight = runInstall({ mode, role, write: false }, deps);
        expect(preflight.device.infoText).toBe(SENSE_INFO);
        expect(preflight.artifact.imagePath).toContain(`slimboard_${role}`);
        expect(existsSync(join(mount, `slimboard_${role}.uf2`))).toBe(false);
      }
    }
    for (const bad of [SENSE_INFO.replace("0.6.1 ", "0.6.10 "),
                       SENSE_INFO.replace("Nov 12", "Nov 13"),
                       SENSE_INFO.replace("7.3.0", "7.0.0")]) {
      writeFileSync(join(mount, "INFO_UF2.TXT"), bad);
      for (const role of ["dongle", "left", "right"] as const) {
        expect(() => runInstall({ ...action, role, write: true }, deps)).toThrow(/Unverified XIAO Sense/);
        expect(existsSync(join(mount, `slimboard_${role}.uf2`))).toBe(false);
      }
    }
  });

  test("dry-run validates everything without writing to target mountpoint", () => {
    const { rootDir } = setupSyntheticRepo();
    const mnt = makeFakeMount(VALID_INFO_SEEED);
    let lsblkCalls = 0;

    const result = runInstall(
      { mode: "flash", role: "left", write: false },
      {
        rootDir,
        platform: "linux",
        listBlockDevices: () => {
          lsblkCalls++;
          return makeXiaoLsblk(mnt);
        },
      },
    );

    expect(lsblkCalls).toBe(1);
    expect(result.write).toBe(false);
    expect(result.written).toBe(false);
    expect(formatSummary(result)).toContain("0x27000..0x271ff");
    expect(formatSummary(result)).toContain("Board-ID: Seeed_XIAO_nRF52840");
    expect(formatSummary(result)).toContain("SoftDevice: S140 7.3.0");
    expect(result.targetPath).toBe(join(mnt, "slimboard_left.uf2"));
    expect(existsSync(result.targetPath)).toBe(false);
  });

  for (const mode of ["flash", "restore"] as const) {
    test(`${mode} rejects a protected last block before accessing any device, even with a matching hash`, () => {
      const { rootDir } = setupSyntheticRepo();
      const good = loadVerifiedArtifact(rootDir, mode, "dongle");
      const manifest = JSON.parse(readFileSync(good.manifestPath, "utf8"));
      for (const address of [0, 0x1000, 0x26f00, 0xea000, 0xec000, 0xf4000, 0xfe000, 0xff000, 0x10001000]) {
        const bad = Buffer.from(good.bytes);
        bad.writeUInt32LE(address, bad.length - 512 + 12);
        writeFileSync(good.imagePath, bad);
        manifest.dongle = sha256Hex(bad);
        writeFileSync(good.manifestPath, JSON.stringify(manifest));
        let probes = 0;
        expect(() => runInstall({ mode, role: "dongle", write: true }, {
          rootDir, platform: "linux", listBlockDevices: () => { probes++; return { blockdevices: [] }; },
        })).toThrow(/outside \[0x00027000, 0x000ea000\)/);
        expect(probes).toBe(0);
      }
    });

    test(`${mode} reports an uncertain disconnect during flush and never retries or overwrites`, () => {
      const { rootDir } = setupSyntheticRepo();
      const mount = makeFakeMount(VALID_INFO_SEEED);
      const run = () => runInstall({ mode, role: "left", write: true }, {
        rootDir, platform: "linux", listBlockDevices: () => makeXiaoLsblk(mount),
      });
      const flush = spyOn(fs, "fsyncSync").mockImplementation(() => {
        throw Object.assign(new Error("volume disconnected"), { code: "EIO" });
      });
      try {
        expect(run).toThrow(/unconfirmed \(EIO\)/);
        expect(run).toThrow(/Refusing to overwrite/);
        expect(flush).toHaveBeenCalledTimes(1);
      } finally {
        flush.mockRestore();
      }
    });
  }

  test("--write re-verifies device and writes exact validated UF2 bytes", () => {
    const { rootDir, restoreBytes } = setupSyntheticRepo();
    const mnt = makeFakeMount(VALID_INFO_ADAFRUIT);
    let lsblkCalls = 0;

    const result = runInstall(
      { mode: "restore", role: "right", write: true },
      {
        rootDir,
        platform: "linux",
        listBlockDevices: () => {
          lsblkCalls++;
          return makeXiaoLsblk(mnt, { partition: true });
        },
      },
    );

    expect(lsblkCalls).toBe(2);
    expect(result.write).toBe(true);
    expect(result.written).toBe(true);
    expect(existsSync(result.targetPath)).toBe(true);
    const written: Uint8Array = new Uint8Array(readFileSync(result.targetPath));
    expect(written).toEqual(restoreBytes.right);
  });

  test("--write aborts if device changes between initial check and re-verification", () => {
    const { rootDir } = setupSyntheticRepo();
    const mnt1 = makeFakeMount(VALID_INFO_SEEED);
    const mnt2 = makeFakeMount(VALID_INFO_ADAFRUIT);
    let lsblkCalls = 0;

    expect(() =>
      runInstall(
        { mode: "flash", role: "dongle", write: true },
        {
          rootDir,
          platform: "linux",
          listBlockDevices: () => {
            lsblkCalls++;
            return lsblkCalls === 1
              ? makeXiaoLsblk(mnt1, { path: "/dev/sda" })
              : makeXiaoLsblk(mnt2, { path: "/dev/sdb" });
          },
        },
      ),
    ).toThrow("Target device changed between checks");

    expect(existsSync(join(mnt1, "slimboard_dongle.uf2"))).toBe(false);
    expect(existsSync(join(mnt2, "slimboard_dongle.uf2"))).toBe(false);
  });

  test("--write refuses to follow planted symlink or overwrite existing target file", () => {
    const { rootDir } = setupSyntheticRepo();
    const mnt = makeFakeMount(VALID_INFO_SEEED);
    const outsideDir = makeTempDir("derp-victim-");
    const victimFile = join(outsideDir, "victim.txt");
    writeFileSync(victimFile, "do not overwrite");
    symlinkSync(victimFile, join(mnt, "slimboard_left.uf2"));

    expect(() =>
      runInstall(
        { mode: "flash", role: "left", write: true },
        {
          rootDir,
          platform: "linux",
          listBlockDevices: () => makeXiaoLsblk(mnt),
        },
      ),
    ).toThrow();

    expect(readFileSync(victimFile, "utf-8")).toBe("do not overwrite");
  });

  test("rejects non-linux platform", () => {
    const { rootDir } = setupSyntheticRepo();
    expect(() =>
      runInstall(
        { mode: "flash", role: "left", write: false },
        {
          rootDir,
          platform: "darwin",
          listBlockDevices: () => ({ blockdevices: [] }),
        },
      ),
    ).toThrow("Unsupported platform");
  });
});

describe("ZMK recovery kit", () => {
  function sourceKit() {
    const { rootDir, restoreBytes } = setupSyntheticRepo();
    const source = makeTempDir();
    const dir = join(rootDir, ".local", "recovery");
    const names = Object.keys(restoreBytes).map(role => `slimboard_${role}-seeeduino_xiao_ble-zmk.uf2`);
    for (const name of names) writeFileSync(join(source, name), readFileSync(join(dir, name)));
    writeFileSync(join(source, "settings_reset.uf2"), restoreBytes.left);
    rmSync(dir, { recursive: true });
    return { rootDir, source, dir, names };
  }

  test("imports verified files only, repeating is safe", () => {
    const { rootDir, source, dir } = sourceKit();
    expect(recovery(rootDir, source)).toHaveLength(3);
    expect(recovery(rootDir, source)).toEqual(recovery(rootDir));
    expect(existsSync(join(dir, "settings_reset.uf2"))).toBe(false);
  });

  test("verifies the entire source before installing any part of it", () => {
    const { rootDir, source, dir, names } = sourceKit();
    writeFileSync(join(source, names[2]), makeSyntheticUf2(66));
    expect(() => recovery(rootDir, source)).toThrow(/SHA256/);
    expect(existsSync(dir)).toBe(false);
  });

  test("does not replace mismatched existing local files", () => {
    const { rootDir, source, dir, names } = sourceKit();
    mkdirSync(dir);
    writeFileSync(join(dir, names[1]), "user recovery");
    expect(() => recovery(rootDir, source)).toThrow(/SHA256/);
    expect(readFileSync(join(dir, names[1]), "utf8")).toBe("user recovery");
    expect(existsSync(join(dir, names[0]))).toBe(false);
  });

  test("refuses preflight and write if the matching recovery image is missing", () => {
    const { rootDir } = sourceKit();
    let called = false;
    for (const write of [false, true]) {
      expect(() => runInstall({ mode: "flash", role: "left", write }, {
        rootDir, listBlockDevices: () => { called = true; return { blockdevices: [] }; },
      })).toThrow(/restore\/left/);
    }
    expect(called).toBe(false);
  });
});

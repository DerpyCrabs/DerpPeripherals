import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, copyFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SCRIPT = resolve(import.meta.dir, "import-layout.ts");
const SLIMBOARD_REF = resolve(import.meta.dir, "../../slimboard");
const SHIELD_REL = join("boards", "shields", "slimboard");
const REF_KEYMAP = readFileSync(join(SLIMBOARD_REF, SHIELD_REL, "slimboard.keymap"), "utf8");
const REF_LAYOUT = readFileSync(join(SLIMBOARD_REF, SHIELD_REL, "slimboard-layouts.dtsi"), "utf8");

interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function runImport(args: string[]): RunResult {
  const proc = Bun.spawnSync([process.execPath, SCRIPT, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode,
    stdout: Buffer.from(proc.stdout).toString("utf8"),
    stderr: Buffer.from(proc.stderr).toString("utf8"),
  };
}

interface Fixture {
  root: string;
  slimboardDir: string;
  keymapPath: string;
  layoutPath: string;
  outPath: string;
}

function withFixture(fn: (fx: Fixture) => void): void {
  const root = mkdtempSync(join(tmpdir(), "derp-import-layout-"));
  const slimboardDir = join(root, "slimboard");
  const shieldDir = join(slimboardDir, SHIELD_REL);
  mkdirSync(shieldDir, { recursive: true });
  const keymapPath = join(shieldDir, "slimboard.keymap");
  const layoutPath = join(shieldDir, "slimboard-layouts.dtsi");
  const outPath = join(root, "layout.derp");
  writeFileSync(keymapPath, REF_KEYMAP, "utf8");
  writeFileSync(layoutPath, REF_LAYOUT, "utf8");
  try {
    fn({ root, slimboardDir, keymapPath, layoutPath, outPath });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function replaceOnce(src: string, target: string, replacement: string): string {
  const idx = src.indexOf(target);
  if (idx === -1) throw new Error(`Fixture target not found: ${target}`);
  return src.slice(0, idx) + replacement + src.slice(idx + target.length);
}

describe("tools/import-layout.ts CLI", () => {
  test("generates output, passes matching --check, and fails mismatched or missing --check without overwriting", () => {
    withFixture(({ slimboardDir, outPath }) => {
      const missing = runImport(["--check", "--slimboard", slimboardDir, "--out", outPath]);
      expect(missing.exitCode).not.toBe(0);
      expect(missing.stderr).toContain("does not exist");
      expect(existsSync(outPath)).toBe(false);

      const gen = runImport(["--slimboard", slimboardDir, "--out", outPath]);
      expect(gen.exitCode).toBe(0);
      expect(gen.stdout).toContain("5 layers x 42 keys = 210 bindings");

      const generated = readFileSync(outPath, "utf8");
      expect(generated).toContain("pub const LAYER_COUNT: usize = 5usize;");
      expect(generated).toContain("pub const KEY_COUNT: usize = 42usize;");

      const ok = runImport(["--check", "--slimboard", slimboardDir, "--out", outPath]);
      expect(ok.exitCode).toBe(0);
      expect(ok.stdout).toContain("OK:");

      const stale = `${generated}// local drift\n`;
      writeFileSync(outPath, stale, "utf8");

      const mismatch = runImport(["--check", "--slimboard", slimboardDir, "--out", outPath]);
      expect(mismatch.exitCode).not.toBe(0);
      expect(mismatch.stderr).toContain("out of date");
      expect(readFileSync(outPath, "utf8")).toBe(stale);
    });
  });

  for (const [label, target, replacement, expectedErr] of [
    ["unknown behavior in layer", "&kp W", "&mt LSHFT W", "Unknown behavior '&mt'"],
    ["unknown keycode in layer", "&kp W", "&kp F13", "Unknown keycode 'F13'"],
    ["unsupported &bt subcommand", "&bt BT_CLR", "&bt BT_SEL", "Unsupported '&bt BT_SEL'"],
    ["out-of-range &mo layer", "&mo 1", "&mo 5", "Layer index out of range"],
    ["mismatched &mo_tog layers", "MO_TOG(4)", "&mo_tog 4 3", "Invalid '&mo_tog 4 3'"],
    ["wrong layer binding count", "&kp ESC", "", "expected exactly 42"],
    ["unexpected layer name", "win_layer {", "extra_layer {", "Layer 4 name mismatch"],
  ] as const) {
    test(`rejects ${label}`, () => {
      withFixture(({ slimboardDir, keymapPath, outPath }) => {
        writeFileSync(keymapPath, replaceOnce(REF_KEYMAP, target, replacement), "utf8");
        const res = runImport(["--slimboard", slimboardDir, "--out", outPath]);
        expect(res.exitCode).not.toBe(0);
        expect(res.stderr).toContain(expectedErr);
        expect(existsSync(outPath)).toBe(false);
      });
    });
  }

  for (const [label, target, replacement] of [
    ["ctrl_prtsc resolving to media key", "bindings = <&kp LC(PSCRN)>;", "bindings = <&kp C_PP>;"],
    ["ctrl_prtsc resolving to bare modifier", "bindings = <&kp LC(PSCRN)>;", "bindings = <&kp LCTRL>;"],
    [
      "ctrl_prtsc with multi-step macro bindings",
      "bindings = <&kp LC(PSCRN)>;",
      "bindings = <&kp LC(PSCRN)>, <&kp A>;",
    ],
    [
      "win_once targeting non-zero layer",
      "bindings = <&macro_param_1to1>, <&kp MACRO_PLACEHOLDER>, <&to 0>;",
      "bindings = <&macro_param_1to1>, <&kp MACRO_PLACEHOLDER>, <&to 1>;",
    ],
    [
      "win_once with extra trailing macro step",
      "bindings = <&macro_param_1to1>, <&kp MACRO_PLACEHOLDER>, <&to 0>;",
      "bindings = <&macro_param_1to1>, <&kp MACRO_PLACEHOLDER>, <&to 0>, <&kp ESC>;",
    ],
    ["mo_tog with unexpected behavior bindings", "bindings = <&mo>, <&tog>;", "bindings = <&mo>, <&kp>;"],
    ["mo_tog tap preference", "hold-preferred", "tap-preferred"],
    ["mo_tog zero timeout", "tapping-term-ms = <200>", "tapping-term-ms = <0>"],
    ["win_once changed arity", "#binding-cells = <1>", "#binding-cells = <2>"],
    ["ctrl_prtsc added step", "bindings = <&kp LC(PSCRN)>;", "bindings = <&kp LC(PSCRN)>; wait-ms = <90>;"],
  ] as const) {
    test(`rejects unsupported macro/behavior change: ${label}`, () => {
      withFixture(({ slimboardDir, keymapPath, outPath }) => {
        writeFileSync(keymapPath, replaceOnce(REF_KEYMAP, target, replacement), "utf8");
        const res = runImport(["--slimboard", slimboardDir, "--out", outPath]);
        expect(res.exitCode).not.toBe(0);
        expect(existsSync(outPath)).toBe(false);
      });
    });
  }

  test("imports changed positions, HID usage and timing into the shared keyboard engine", () => {
    withFixture(({ root, slimboardDir, keymapPath, outPath }) => {
      const args = ["--slimboard", slimboardDir, "--out", outPath];
      expect(runImport(args).exitCode).toBe(0);
      const changed = REF_KEYMAP
        .replace("bindings = <&kp RET>;", "bindings = <&kp TAB>;")
        .replace("key-positions = <16 19>;", "key-positions = <16 18>;")
        .replaceAll("timeout-ms = <50>;", "timeout-ms = <75>;")
        .replaceAll("MO_TOG(4)", "MO_TOG(3)")
        .replace("tapping-term-ms = <200>;", "tapping-term-ms = <240>;");
      writeFileSync(keymapPath, changed);
      expect(runImport(["--check", ...args]).stderr).toContain("out of date");
      expect(runImport(args).exitCode).toBe(0);
      expect(runImport(["--check", ...args]).exitCode).toBe(0);

      // Imports resolve next to their declaring module first. Exercise the
      // real engine beside the fixture without touching the project layout.
      copyFileSync(resolve(import.meta.dir, "../src/keyboard.derp"), join(root, "keyboard.derp"));
      const main = join(root, "verify.derp");
      writeFileSync(main, `import keyboard.{Keyboard};
import layout.{HOLD_US};
fn main() -> i32 can(Panic) {
    var k = Keyboard.new();
    k.snapshot(0, 1u32 << 10u32, 0);
    assert(HOLD_US == 240000, "wrong hold term in generated module");
    assert(k.delay(0) == 75000, "keyboard did not load new combo timeout");
    k.snapshot(1, 1u32 << 6u32, 65000);
    assert(k.usb.current.down(43) && !k.usb.current.down(40), "wrong combo usage");
    k.snapshot(0, 0, 66000);
    assert(!k.usb.current.down(43), "missing combo release");
    k.snapshot(1, 0, 67000);
    k.snapshot(0, 1u32 << 20u32, 68000);
    k.snapshot(0, (1u32 << 20u32) | (1u32 << 6u32), 69000);
    k.snapshot(0, 1u32 << 20u32, 70000);
    k.snapshot(0, 0, 71000);
    assert(k.layer() == 3, "toggle ignored the imported target layer");
    k.disconnect(0);
    assert(k.layer() == 0, "orphan toggle after disconnect");
    return 0;
}
`);
      const sdk = resolve(import.meta.dir, "../../DerpL");
      const compiler = Bun.env.DERP || join(sdk, "bin/derp");
      const run = Bun.spawnSync([compiler, "run", main, "-I", root, "-I", resolve(import.meta.dir, "../src"),
        "--target-dir", join(root, "cache")], {
        cwd: root,
        env: { ...Bun.env, DERP_STD_DIR: Bun.env.DERP_STD_DIR || join(sdk, "std") },
      });
      expect(run.exitCode, run.stderr.toString()).toBe(0);
    });
  });

  for (const [label, target, replacement] of [
    ["unsupported combo binding", "bindings = <&kp RET>;", "bindings = <&kp LG(TAB)>;"],
    ["changed combo key-positions", "key-positions = <16 19>;", "key-positions = <16 20>;"],
    ["changed combo timeout-ms", "timeout-ms = <50>;", "timeout-ms = <80>;"],
    ["extra release property", "timeout-ms = <50>;", "timeout-ms = <50>; slow-release;"],
    ["out-of-bounds index", "key-positions = <16 19>;", "key-positions = <16 42>;"],
    ["duplicate key", "key-positions = <16 19>;", "key-positions = <16 16>;"],
    [
      "added unsupported combo",
      "bindings = <&kp P>;\n                };",
      "bindings = <&kp P>;\n                };\n                combo_esc {\n                        timeout-ms = <50>;\n                        key-positions = <1 2>;\n                        bindings = <&kp ESC>;\n                };",
    ],
  ] as const) {
    test(`rejects unsupported combo change: ${label}`, () => {
      withFixture(({ slimboardDir, keymapPath, outPath }) => {
        writeFileSync(keymapPath, replaceOnce(REF_KEYMAP, target, replacement), "utf8");
        const res = runImport(["--slimboard", slimboardDir, "--out", outPath]);
        expect(res.exitCode).not.toBe(0);
        expect(existsSync(outPath)).toBe(false);
      });
    });
  }

  test("rejects malformed physical layout key counts and invalid geometry entries", () => {
    const firstKey = ", <&key_physical_attrs 100 100  100   37       0     0     0>";
    const cases: Array<[string, string, string]> = [
      ["41 physical keys", replaceOnce(REF_LAYOUT, firstKey, ""), "Expected 42 physical keys, found 41"],
      [
        "43 physical keys",
        replaceOnce(REF_LAYOUT, firstKey, `${firstKey}\n            ${firstKey}`),
        "Expected 42 physical keys, found 43",
      ],
      [
        "non-positive key width",
        replaceOnce(REF_LAYOUT, "<&key_physical_attrs 100 100    0   37", "<&key_physical_attrs 0 100    0   37"),
        "must have positive w/h",
      ],
      [
        "missing geometry field",
        replaceOnce(
          REF_LAYOUT,
          "<&key_physical_attrs 100 100    0   37       0     0     0>",
          "<&key_physical_attrs 100 100    0   37       0     0>",
        ),
        "expected '&key_physical_attrs' + 7 ints",
      ],
    ];

    for (const [_label, mutated, expectedErr] of cases) {
      withFixture(({ slimboardDir, layoutPath, outPath }) => {
        writeFileSync(layoutPath, mutated, "utf8");
        const res = runImport(["--slimboard", slimboardDir, "--out", outPath]);
        expect(res.exitCode).not.toBe(0);
        expect(res.stderr).toContain(expectedErr);
        expect(existsSync(outPath)).toBe(false);
      });
    }
  });
});

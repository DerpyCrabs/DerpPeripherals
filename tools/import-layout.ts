import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const EXPECTED_LAYERS = 5;
const EXPECTED_KEYS = 42;
const EXPECTED_LAYER_NAMES = [
  "default_layer",
  "left_layer",
  "right_layer",
  "function_layer",
  "win_layer",
] as const;

const KIND_NAME = [
  "NONE",
  "TRANS",
  "KEY",
  "MEDIA",
  "MOMENTARY",
  "MO_TOG",
  "WIN_ONCE",
  "MACRO",
  "BOOT",
  "CLEAR",
] as const;

type BindingKind = (typeof KIND_NAME)[number];

interface BindingEntry {
  kind: BindingKind;
  code: number;
  mods: number;
  legend: string;
  source: string;
}

interface GeometryEntry {
  w: number;
  h: number;
  x: number;
  y: number;
  rot: number;
  rx: number;
  ry: number;
}

interface LayerData {
  name: string;
  bindings: BindingEntry[];
}

// USB HID Boot Protocol modifier bitmap (Keyboard/Keypad Page 0x07, 0xE0..0xE7)
const MOD_BITS: Record<string, number> = {
  LCTRL: 0x01,
  LSHFT: 0x02,
  LALT: 0x04,
  LGUI: 0x08,
  RCTRL: 0x10,
  RSHFT: 0x20,
  RALT: 0x40,
  RGUI: 0x80,
};

const MOD_WRAPPER_BITS: Record<string, { bit: number; tag: string }> = {
  LC: { bit: 0x01, tag: "C" },
  LS: { bit: 0x02, tag: "S" },
  LA: { bit: 0x04, tag: "A" },
  LG: { bit: 0x08, tag: "G" },
  RC: { bit: 0x10, tag: "RC" },
  RS: { bit: 0x20, tag: "RS" },
  RA: { bit: 0x40, tag: "RA" },
  RG: { bit: 0x80, tag: "RG" },
};

const MOD_LEGENDS: Record<string, string> = {
  LCTRL: "CTRL",
  LSHFT: "SHFT",
  LALT: "ALT",
  LGUI: "GUI",
  RCTRL: "RCTRL",
  RSHFT: "RSHFT",
  RALT: "RALT",
  RGUI: "RGUI",
};

// USB HID Keyboard/Keypad Page (0x07)
const HID_KEYS: Record<string, { code: number; legend: string; shortLegend?: string }> = {
  A: { code: 0x04, legend: "A" },
  B: { code: 0x05, legend: "B" },
  C: { code: 0x06, legend: "C" },
  D: { code: 0x07, legend: "D" },
  E: { code: 0x08, legend: "E" },
  F: { code: 0x09, legend: "F" },
  G: { code: 0x0a, legend: "G" },
  H: { code: 0x0b, legend: "H" },
  I: { code: 0x0c, legend: "I" },
  J: { code: 0x0d, legend: "J" },
  K: { code: 0x0e, legend: "K" },
  L: { code: 0x0f, legend: "L" },
  M: { code: 0x10, legend: "M" },
  N: { code: 0x11, legend: "N" },
  O: { code: 0x12, legend: "O" },
  P: { code: 0x13, legend: "P" },
  Q: { code: 0x14, legend: "Q" },
  R: { code: 0x15, legend: "R" },
  S: { code: 0x16, legend: "S" },
  T: { code: 0x17, legend: "T" },
  U: { code: 0x18, legend: "U" },
  V: { code: 0x19, legend: "V" },
  W: { code: 0x1a, legend: "W" },
  X: { code: 0x1b, legend: "X" },
  Y: { code: 0x1c, legend: "Y" },
  Z: { code: 0x1d, legend: "Z" },
  N1: { code: 0x1e, legend: "1" },
  N2: { code: 0x1f, legend: "2" },
  N3: { code: 0x20, legend: "3" },
  N4: { code: 0x21, legend: "4" },
  N5: { code: 0x22, legend: "5" },
  N6: { code: 0x23, legend: "6" },
  N7: { code: 0x24, legend: "7" },
  N8: { code: 0x25, legend: "8" },
  N9: { code: 0x26, legend: "9" },
  N0: { code: 0x27, legend: "0" },
  RET: { code: 0x28, legend: "RET" },
  ESC: { code: 0x29, legend: "ESC" },
  BSPC: { code: 0x2a, legend: "BSPC" },
  TAB: { code: 0x2b, legend: "TAB" },
  SPACE: { code: 0x2c, legend: "SPC" },
  MINUS: { code: 0x2d, legend: "-" },
  EQUAL: { code: 0x2e, legend: "=" },
  LBKT: { code: 0x2f, legend: "[" },
  RBKT: { code: 0x30, legend: "]" },
  BSLH: { code: 0x31, legend: "\\" },
  SEMI: { code: 0x33, legend: ";" },
  SQT: { code: 0x34, legend: "'" },
  GRAVE: { code: 0x35, legend: "`" },
  COMMA: { code: 0x36, legend: "," },
  DOT: { code: 0x37, legend: "." },
  FSLH: { code: 0x38, legend: "/" },
  F1: { code: 0x3a, legend: "F1" },
  F2: { code: 0x3b, legend: "F2" },
  F3: { code: 0x3c, legend: "F3" },
  F4: { code: 0x3d, legend: "F4" },
  F5: { code: 0x3e, legend: "F5" },
  F6: { code: 0x3f, legend: "F6" },
  F7: { code: 0x40, legend: "F7" },
  F8: { code: 0x41, legend: "F8" },
  F9: { code: 0x42, legend: "F9" },
  F10: { code: 0x43, legend: "F10" },
  F11: { code: 0x44, legend: "F11" },
  F12: { code: 0x45, legend: "F12" },
  PSCRN: { code: 0x46, legend: "PRTSC", shortLegend: "PSC" },
  INS: { code: 0x49, legend: "INS" },
  HOME: { code: 0x4a, legend: "HOME", shortLegend: "HOM" },
  PG_UP: { code: 0x4b, legend: "PGUP" },
  DEL: { code: 0x4c, legend: "DEL" },
  END: { code: 0x4d, legend: "END" },
  PG_DN: { code: 0x4e, legend: "PGDN" },
  RIGHT: { code: 0x4f, legend: "RGHT", shortLegend: "RGT" },
  LEFT: { code: 0x50, legend: "LEFT", shortLegend: "LFT" },
  DOWN: { code: 0x51, legend: "DOWN" },
  UP: { code: 0x52, legend: "UP" },
};

// Shifted symbols: base HID usage + LSHFT (0x02)
const SHIFTED_KEYS: Record<string, { base: string; legend: string }> = {
  EXCL: { base: "N1", legend: "!" },
  AT: { base: "N2", legend: "@" },
  HASH: { base: "N3", legend: "#" },
  DLLR: { base: "N4", legend: "$" },
  PRCNT: { base: "N5", legend: "%" },
  CARET: { base: "N6", legend: "^" },
  AMPS: { base: "N7", legend: "&" },
  ASTRK: { base: "N8", legend: "*" },
  LPAR: { base: "N9", legend: "(" },
  RPAR: { base: "N0", legend: ")" },
  UNDER: { base: "MINUS", legend: "_" },
  PLUS: { base: "EQUAL", legend: "+" },
  LBRC: { base: "LBKT", legend: "{" },
  RBRC: { base: "RBKT", legend: "}" },
  PIPE: { base: "BSLH", legend: "|" },
  DQT: { base: "SQT", legend: '"' },
  TILDE: { base: "GRAVE", legend: "~" },
};

// USB HID Consumer Page (0x0C)
const MEDIA_KEYS: Record<string, { code: number; legend: string }> = {
  C_NEXT: { code: 0xb5, legend: "NEXT" },
  C_PREV: { code: 0xb6, legend: "PREV" },
  C_PP: { code: 0xcd, legend: "PLAY" },
  C_VOL_UP: { code: 0xe9, legend: "VOL+" },
  C_VOL_DN: { code: 0xea, legend: "VOL-" },
};

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
}

function findMatchingBrace(src: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i];
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  throw new Error(`Unclosed '{' at offset ${openIdx}`);
}

function extractNodeBody(src: string, nodeName: string): string {
  const re = new RegExp(`\\b${nodeName}\\s*\\{`, "g");
  const matches = [...src.matchAll(re)];
  if (matches.length !== 1) {
    throw new Error(`Expected exactly 1 '${nodeName}' node, found ${matches.length}`);
  }
  const m = matches[0];
  const openIdx = m.index! + m[0].length - 1;
  const closeIdx = findMatchingBrace(src, openIdx);
  return src.slice(openIdx + 1, closeIdx);
}

interface MacroDefine {
  param: string;
  body: string;
}

function parsePreprocessor(src: string): { defines: Map<string, MacroDefine>; cleaned: string } {
  const defines = new Map<string, MacroDefine>();
  const kept: string[] = [];

  for (const line of src.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("#")) {
      kept.push(line);
      continue;
    }
    // DTS property names such as `#binding-cells = <2>;` start with `#` but contain `=`.
    if (/^#[A-Za-z0-9_-]+\s*=/.test(trimmed)) {
      kept.push(line);
      continue;
    }
    if (/^#include\s+<[^>]+>$/.test(trimmed)) {
      continue;
    }
    const defMatch = trimmed.match(/^#define\s+([A-Za-z_][A-Za-z0-9_]*)\(([A-Za-z_][A-Za-z0-9_]*)\)\s+(.+)$/);
    if (defMatch) {
      const [, name, param, body] = defMatch;
      defines.set(name, { param, body: body.trim() });
      continue;
    }
    throw new Error(`Unsupported preprocessor directive: ${trimmed}`);
  }

  return { defines, cleaned: kept.join("\n") };
}

function expandDefines(text: string, defines: Map<string, MacroDefine>): string {
  let out = text;
  for (const [name, def] of defines.entries()) {
    const callRe = new RegExp(`\\b${name}\\(([^()]+)\\)`, "g");
    out = out.replace(callRe, (_m, arg: string) => {
      const argTrimmed = arg.trim();
      const paramRe = new RegExp(`\\b${def.param}\\b`, "g");
      return def.body.replace(paramRe, argTrimmed);
    });
  }
  return out;
}

function tokenizeCells(text: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let parenDepth = 0;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "(") {
      parenDepth++;
      cur += ch;
    } else if (ch === ")") {
      parenDepth--;
      if (parenDepth < 0) {
        throw new Error(`Unmatched ')' in bindings: ${text}`);
      }
      cur += ch;
    } else if (/\s/.test(ch) && parenDepth === 0) {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (parenDepth !== 0) {
    throw new Error(`Unclosed '(' in bindings: ${text}`);
  }
  if (cur.length > 0) {
    tokens.push(cur);
  }
  return tokens;
}

interface ParsedKeyExpr {
  kind: "KEY" | "MEDIA";
  code: number;
  mods: number;
  legend: string;
}

function parseKeyExpr(expr: string, compactModLegend: boolean): ParsedKeyExpr {
  let cur = expr;
  let mods = 0;
  const modTags: string[] = [];

  while (true) {
    const wrap = cur.match(/^([A-Z]+)\((.+)\)$/);
    if (!wrap) break;
    const [, fn, inner] = wrap;
    const modInfo = MOD_WRAPPER_BITS[fn];
    if (!modInfo) {
      throw new Error(`Unknown modifier wrapper '${fn}' in '${expr}'`);
    }
    mods |= modInfo.bit;
    modTags.push(modInfo.tag);
    cur = inner;
  }

  if (Object.hasOwn(MOD_BITS, cur)) {
    if (mods !== 0) {
      throw new Error(`Nested modifier around bare modifier '${expr}' is not supported`);
    }
    return {
      kind: "KEY",
      code: 0,
      mods: MOD_BITS[cur],
      legend: MOD_LEGENDS[cur],
    };
  }

  if (Object.hasOwn(MEDIA_KEYS, cur)) {
    if (mods !== 0) {
      throw new Error(`Modifiers on media key '${expr}' are not supported`);
    }
    const media = MEDIA_KEYS[cur];
    return { kind: "MEDIA", code: media.code, mods: 0, legend: media.legend };
  }

  if (Object.hasOwn(SHIFTED_KEYS, cur)) {
    const shifted = SHIFTED_KEYS[cur];
    const base = HID_KEYS[shifted.base];
    const combinedMods = mods | MOD_BITS.LSHFT;
    const legend =
      modTags.length > 0 ? `${modTags.join("")}-${shifted.legend}` : shifted.legend;
    return { kind: "KEY", code: base.code, mods: combinedMods, legend };
  }

  if (Object.hasOwn(HID_KEYS, cur)) {
    const key = HID_KEYS[cur];
    let legend = key.legend;
    if (modTags.length > 0) {
      const baseLeg = compactModLegend && key.shortLegend ? key.shortLegend : key.legend;
      legend = `${modTags.join("")}-${baseLeg}`;
    }
    return { kind: "KEY", code: key.code, mods, legend };
  }

  throw new Error(`Unknown keycode '${cur}' in expression '${expr}'`);
}

// Read the subset of flat DTS nodes used by the Choc shield. Require the
// complete property set: an ignored timing, layer or release flag would make
// --check accept different keyboard behavior.
function children(src: string, name: string, compatible?: string): Map<string, string> {
  let body = extractNodeBody(src, name).trim();
  if (compatible) {
    const prefix = body.match(/^compatible\s*=\s*"([^"]+)"\s*;/);
    if (prefix?.[1] !== compatible) throw Error("Unexpected compatible for " + name);
    body = body.slice(prefix[0].length).trimStart();
  }
  const nodes = new Map<string, string>();
  while (body) {
    const match = body.match(/^([A-Za-z_]\w*(?:\s*:\s*[A-Za-z_]\w*)?)\s*\{([^{}]*)\}\s*;/);
    if (!match) throw Error("Unexpected content in " + name + " near " + body.slice(0, 40));
    const key = match[1].replace(/\s/g, "");
    if (nodes.has(key)) throw Error("Duplicate node " + key);
    nodes.set(key, match[2]);
    body = body.slice(match[0].length).trimStart();
  }
  return nodes;
}

function properties(node: string, body: string | undefined, names: string[]): Record<string, string> {
  if (!body) throw Error("Missing required node " + node);
  const fields: Record<string, string> = Object.create(null);
  for (const part of body.split(";")) {
    if (!part.trim()) continue;
    const match = part.match(/^\s*([#\w-]+)\s*=\s*([^;]+?)\s*$/);
    if (!match || !names.includes(match[1]) || Object.hasOwn(fields, match[1])) {
      throw Error("Unexpected or duplicate property in " + node + " near " + part.trim().slice(0, 40));
    }
    fields[match[1]] = match[2].replace(/\s+/g, " ").replace(/\s*,\s*/g, ",");
  }
  if (!body.trimEnd().endsWith(";") || names.some(name => !fields[name])) {
    throw Error("Incomplete properties in " + node);
  }
  return fields;
}

function interval(raw: string, node: string): number {
  const match = raw.match(/^<\s*(\d+)\s*>$/);
  const us = match && Number(match[1]) * 1000;
  if (!us || us > 0x7fffffff) throw Error("Invalid millisecond interval in " + node);
  return us;
}

function parseMacros(src: string): ParsedKeyExpr {
  const nodes = children(src, "macros");
  const required = ["compatible", "#binding-cells", "bindings"];
  const ctrl = properties("ctrl_prtsc", nodes.get("ctrl_prtsc:ctrl_prtsc"), required);
  const win = properties("win_once", nodes.get("win_once:win_once"), required);
  if (nodes.size !== 2) throw Error("Unexpected macro in Slimboard keymap");
  const key = ctrl.bindings.match(/^<&kp ([^<> ]+)>$/);
  if (ctrl.compatible !== '"zmk,behavior-macro"' || ctrl["#binding-cells"] !== "<0>" || !key) {
    throw Error("Unexpected ctrl_prtsc definition");
  }
  const parsed = parseKeyExpr(key[1], true);
  if (parsed.kind !== "KEY" || parsed.code === 0) throw Error("ctrl_prtsc needs a keyboard usage");
  if (win.compatible !== '"zmk,behavior-macro-one-param"' || win["#binding-cells"] !== "<1>" ||
      win.bindings !== "<&macro_param_1to1>,<&kp MACRO_PLACEHOLDER>,<&to 0>") {
    throw Error("Unexpected win_once definition");
  }
  return parsed;
}

function holdTime(src: string): number {
  const nodes = children(src, "behaviors");
  const mo = properties("mo_tog", nodes.get("mo_tog:behavior_mo_tog"),
    ["compatible", "#binding-cells", "flavor", "tapping-term-ms", "bindings"]);
  if (nodes.size !== 1 || mo.compatible !== '"zmk,behavior-hold-tap"' || mo["#binding-cells"] !== "<2>" ||
      mo.flavor !== '"hold-preferred"' || mo.bindings !== "<&mo>,<&tog>") {
    throw Error("Unsupported hold-tap behavior");
  }
  return interval(mo["tapping-term-ms"], "mo_tog");
}

interface Combo { first: number; second: number; code: number; timeout: number }
interface Keymap { layers: LayerData[]; combos: Combo[]; holdUs: number }

function parseCombos(src: string): Combo[] {
  const combos: Combo[] = [];
  const used = new Set<number>();
  for (const [name, body] of children(src, "combos", "zmk,combos")) {
    const p = properties(name, body, ["key-positions", "bindings", "timeout-ms"]);
    const positions = p["key-positions"].match(/^<\s*(\d+) (\d+)\s*>$/);
    const binding = p.bindings.match(/^<&kp ([A-Z0-9_]+)>$/);
    if (!positions || !binding) throw Error("Expected one pair and one key in " + name);
    const first = Number(positions[1]), second = Number(positions[2]);
    for (const pos of [first, second]) {
      if (pos >= EXPECTED_KEYS || used.has(pos)) throw Error("Invalid or overlapping combo position in " + name);
      used.add(pos);
    }
    const key = parseKeyExpr(binding[1], false);
    if (key.kind !== "KEY" || !key.code || key.mods) throw Error("Unsupported combo output in " + name);
    const timeout = interval(p["timeout-ms"], name);
    if (combos.length && combos[0].timeout !== timeout) throw Error("Combo timeouts must match");
    combos.push({ first, second, code: key.code, timeout });
  }
  if (combos.length !== 4) throw Error("The Choc engine has four independent combo slots");
  return combos;
}

function parseIntStrict(raw: string, context: string): number {
  let inner = raw.trim();
  if (inner.startsWith("(") && inner.endsWith(")")) {
    inner = inner.slice(1, -1).trim();
  }
  if (!/^-?\d+$/.test(inner)) {
    throw new Error(`Invalid integer '${raw}' in ${context}`);
  }
  const val = Number.parseInt(inner, 10);
  if (!Number.isSafeInteger(val) || val < -2147483648 || val > 2147483647) {
    throw new Error(`Integer out of i32 range '${raw}' in ${context}`);
  }
  return val;
}

function parseLayerBindings(
  layerName: string,
  rawBindings: string,
  defines: Map<string, MacroDefine>,
  ctrlPrtsc: ParsedKeyExpr,
): BindingEntry[] {
  const expanded = expandDefines(rawBindings, defines);
  const tokens = tokenizeCells(expanded);
  const out: BindingEntry[] = [];

  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (!tok.startsWith("&")) {
      throw new Error(`Unexpected token '${tok}' in layer '${layerName}' (expected '&behavior')`);
    }

    if (tok === "&none") {
      out.push({ kind: "NONE", code: 0, mods: 0, legend: "", source: "&none" });
      i += 1;
    } else if (tok === "&trans") {
      out.push({ kind: "TRANS", code: 0, mods: 0, legend: "TRNS", source: "&trans" });
      i += 1;
    } else if (tok === "&bootloader") {
      out.push({ kind: "BOOT", code: 0, mods: 0, legend: "BOOT", source: "&bootloader" });
      i += 1;
    } else if (tok === "&ctrl_prtsc") {
      out.push({
        kind: "MACRO",
        code: ctrlPrtsc.code,
        mods: ctrlPrtsc.mods,
        legend: ctrlPrtsc.legend,
        source: "&ctrl_prtsc",
      });
      i += 1;
    } else if (tok === "&kp") {
      if (i + 1 >= tokens.length) {
        throw new Error(`Missing argument for '&kp' in layer '${layerName}'`);
      }
      const arg = tokens[i + 1];
      const parsed = parseKeyExpr(arg, false);
      out.push({
        kind: parsed.kind,
        code: parsed.code,
        mods: parsed.mods,
        legend: parsed.legend,
        source: `&kp ${arg}`,
      });
      i += 2;
    } else if (tok === "&mo") {
      if (i + 1 >= tokens.length) {
        throw new Error(`Missing layer argument for '&mo' in layer '${layerName}'`);
      }
      const layerIdx = parseIntStrict(tokens[i + 1], `${layerName} &mo`);
      if (layerIdx < 0 || layerIdx >= EXPECTED_LAYERS) {
        throw new Error(`Layer index out of range for '&mo ${layerIdx}' in '${layerName}'`);
      }
      out.push({
        kind: "MOMENTARY",
        code: layerIdx,
        mods: 0,
        legend: `MO${layerIdx}`,
        source: `&mo ${layerIdx}`,
      });
      i += 2;
    } else if (tok === "&mo_tog") {
      if (i + 2 >= tokens.length) {
        throw new Error(`Missing arguments for '&mo_tog' in layer '${layerName}'`);
      }
      const holdLayer = parseIntStrict(tokens[i + 1], `${layerName} &mo_tog hold`);
      const tapLayer = parseIntStrict(tokens[i + 2], `${layerName} &mo_tog tap`);
      if (holdLayer !== tapLayer || holdLayer < 0 || holdLayer >= EXPECTED_LAYERS) {
        throw new Error(
          `Invalid '&mo_tog ${holdLayer} ${tapLayer}' in '${layerName}' (expected identical valid layer)`,
        );
      }
      out.push({
        kind: "MO_TOG",
        code: holdLayer,
        mods: 0,
        legend: `MT${holdLayer}`,
        source: `MO_TOG(${holdLayer})`,
      });
      i += 3;
    } else if (tok === "&win_once") {
      if (i + 1 >= tokens.length) {
        throw new Error(`Missing argument for '&win_once' in layer '${layerName}'`);
      }
      const arg = tokens[i + 1];
      const parsed = parseKeyExpr(arg, true);
      if (parsed.kind !== "KEY" || parsed.code === 0) {
        throw new Error(`'&win_once ${arg}' must resolve to a KEY with non-zero code`);
      }
      out.push({
        kind: "WIN_ONCE",
        code: parsed.code,
        mods: parsed.mods,
        legend: parsed.legend,
        source: `&win_once ${arg}`,
      });
      i += 2;
    } else if (tok === "&bt") {
      if (i + 1 >= tokens.length) {
        throw new Error(`Missing argument for '&bt' in layer '${layerName}'`);
      }
      const sub = tokens[i + 1];
      if (sub !== "BT_CLR") {
        throw new Error(`Unsupported '&bt ${sub}' in layer '${layerName}'`);
      }
      out.push({ kind: "CLEAR", code: 0, mods: 0, legend: "BTCLR", source: "&bt BT_CLR" });
      i += 2;
    } else {
      throw new Error(`Unknown behavior '${tok}' in layer '${layerName}'`);
    }
  }

  if (out.length !== EXPECTED_KEYS) {
    throw new Error(
      `Layer '${layerName}' has ${out.length} bindings, expected exactly ${EXPECTED_KEYS}`,
    );
  }
  return out;
}

function parseKeymap(rawSrc: string): Keymap {
  const { defines, cleaned } = parsePreprocessor(stripComments(rawSrc));
  const ctrlPrtsc = parseMacros(cleaned);
  const holdUs = holdTime(cleaned);
  const combos = parseCombos(cleaned);
  const layers: LayerData[] = [];
  for (const [name, body] of children(cleaned, "keymap", "zmk,keymap")) {
    const cells = properties(name, body, ["bindings"]).bindings.match(/^<([^<>]+)>$/);
    if (!cells) throw Error("Invalid binding group for " + name);
    layers.push({ name, bindings: parseLayerBindings(name, cells[1], defines, ctrlPrtsc) });
  }

  if (layers.length !== EXPECTED_LAYERS) {
    throw new Error(`Expected ${EXPECTED_LAYERS} layers, found ${layers.length}`);
  }
  for (let i = 0; i < EXPECTED_LAYERS; i++) {
    if (layers[i].name !== EXPECTED_LAYER_NAMES[i]) {
      throw new Error(
        `Layer ${i} name mismatch: expected '${EXPECTED_LAYER_NAMES[i]}', found '${layers[i].name}'`,
      );
    }
  }
  return { layers, combos, holdUs };
}

function parsePhysicalLayout(rawSrc: string): GeometryEntry[] {
  const noComments = stripComments(rawSrc);
  const { cleaned } = parsePreprocessor(noComments);

  const nodeMatch = cleaned.match(/physical_layout0\s*:\s*physical_layout_0\s*\{/);
  if (!nodeMatch || nodeMatch.index === undefined) {
    throw new Error("Missing 'physical_layout0: physical_layout_0' node in slimboard-layouts.dtsi");
  }
  const openIdx = nodeMatch.index + nodeMatch[0].length - 1;
  const closeIdx = findMatchingBrace(cleaned, openIdx);
  const body = cleaned.slice(openIdx + 1, closeIdx);

  if (!/compatible\s*=\s*"zmk,physical-layout"\s*;/.test(body)) {
    throw new Error(`physical_layout0 missing compatible = "zmk,physical-layout";`);
  }

  const keysMatch = body.match(/\bkeys\s*=\s*([\s\S]*?);/);
  if (!keysMatch) {
    throw new Error("Missing 'keys = ...;' property in physical_layout0");
  }

  const keysRaw = keysMatch[1].trim();
  const entries: GeometryEntry[] = [];
  let cursor = 0;

  while (cursor < keysRaw.length) {
    const rest = keysRaw.slice(cursor);
    const ws = rest.match(/^\s*/);
    cursor += ws ? ws[0].length : 0;
    if (cursor >= keysRaw.length) break;

    if (entries.length > 0) {
      if (keysRaw[cursor] !== ",") {
        throw new Error(
          `Expected ',' between key_physical_attrs entries near: '${keysRaw.slice(cursor, cursor + 30)}'`,
        );
      }
      cursor++;
      const ws2 = keysRaw.slice(cursor).match(/^\s*/);
      cursor += ws2 ? ws2[0].length : 0;
    }

    if (keysRaw[cursor] !== "<") {
      throw new Error(
        `Expected '<' starting key_physical_attrs near: '${keysRaw.slice(cursor, cursor + 30)}'`,
      );
    }
    const endIdx = keysRaw.indexOf(">", cursor + 1);
    if (endIdx === -1) {
      throw new Error("Unclosed '<' in physical layout keys");
    }
    const cellContent = keysRaw.slice(cursor + 1, endIdx);
    cursor = endIdx + 1;

    const tokens = tokenizeCells(cellContent);
    if (tokens.length !== 8 || tokens[0] !== "&key_physical_attrs") {
      throw new Error(
        `Key ${entries.length} expected '&key_physical_attrs' + 7 ints, got: <${cellContent.trim()}>`,
      );
    }
    const [w, h, x, y, rot, rx, ry] = tokens
      .slice(1)
      .map((t, idx) => parseIntStrict(t, `key[${entries.length}].field[${idx}]`));

    if (w <= 0 || h <= 0) {
      throw new Error(`Key ${entries.length} must have positive w/h, got w=${w}, h=${h}`);
    }
    entries.push({ w, h, x, y, rot, rx, ry });
  }

  if (entries.length !== EXPECTED_KEYS) {
    throw new Error(`Expected ${EXPECTED_KEYS} physical keys, found ${entries.length}`);
  }
  return entries;
}

function escapeDerpString(s: string): string {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c > 0x7e) {
      throw new Error(`Non-ASCII legend '${s}'`);
    }
  }
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function fmtHexU8(n: number): string {
  if (n < 0 || n > 255) {
    throw new Error(`u8 out of range: ${n}`);
  }
  return n === 0 ? "0u8" : `0x${n.toString(16).padStart(2, "0")}u8`;
}

function fmtI32(n: number): string {
  return `${n}i32`;
}

function generateDerp({ layers, combos, holdUs }: Keymap, geom: GeometryEntry[]): string {
  const lines: string[] = [];

  lines.push("// Generated by tools/import-layout.ts from slimboard (branch: choc).");
  lines.push("// Do not edit manually; re-run `bun tools/import-layout.ts` to regenerate.");
  lines.push("");
  lines.push("pub const NONE: u8 = 0u8;");
  lines.push("pub const TRANS: u8 = 1u8;");
  lines.push("pub const KEY: u8 = 2u8;");
  lines.push("pub const MEDIA: u8 = 3u8;");
  lines.push("pub const MOMENTARY: u8 = 4u8;");
  lines.push("pub const MO_TOG: u8 = 5u8;");
  lines.push("pub const WIN_ONCE: u8 = 6u8;");
  lines.push("pub const MACRO: u8 = 7u8;");
  lines.push("pub const BOOT: u8 = 8u8;");
  lines.push("pub const CLEAR: u8 = 9u8;");
  lines.push("");
  lines.push(`pub const LAYER_COUNT: usize = ${layers.length}usize;`);
  lines.push(`pub const KEY_COUNT: usize = ${geom.length}usize;`);
  lines.push("");
  lines.push(`pub const HOLD_US: u32 = ${holdUs}u32;`);
  lines.push(`pub const COMBO_US: u32 = ${combos[0].timeout}u32;`);
  lines.push(`pub const COMBO_CODES: [u8; 4] = [${combos.map(c => fmtHexU8(c.code)).join(", ")}];`);
  lines.push("");
  lines.push("pub fn pair(pos: usize) -> usize ensures(result <= 4usize) {");
  combos.forEach(({ first, second }, i) => {
    lines.push(`    if pos == ${first} || pos == ${second} { return ${i}usize; }`);
  });
  lines.push("    return 4usize;");
  lines.push("}");
  lines.push("");
  lines.push("pub struct Binding {");
  lines.push("    pub kind: u8,");
  lines.push("    pub code: u8,");
  lines.push("    pub mods: u8,");
  lines.push("}");
  lines.push("");
  lines.push("pub struct Geometry {");
  lines.push("    pub w: i32,");
  lines.push("    pub h: i32,");
  lines.push("    pub x: i32,");
  lines.push("    pub y: i32,");
  lines.push("    pub rot: i32,");
  lines.push("    pub rx: i32,");
  lines.push("    pub ry: i32,");
  lines.push("}");
  lines.push("");
  lines.push("fn mk_binding(kind: u8, code: u8, mods: u8) -> Binding ensures(result.kind == kind && result.code == code && result.mods == mods) {");
  lines.push("    return Binding { kind: kind, code: code, mods: mods };");
  lines.push("}");
  lines.push("");
  lines.push("fn mk_geom(w: i32, h: i32, x: i32, y: i32, rot: i32, rx: i32, ry: i32) -> Geometry {");
  lines.push("    return Geometry { w: w, h: h, x: x, y: y, rot: rot, rx: rx, ry: ry };");
  lines.push("}");
  lines.push("");

  // Per-layer binding functions
  for (let l = 0; l < layers.length; l++) {
    const layer = layers[l];
    lines.push(`// Layer ${l}: ${layer.name}`);
    lines.push(`fn layer_${l}_binding(pos: usize) -> Binding ensures((result.kind != MOMENTARY && result.kind != MO_TOG) || result.code < 5u8) {`);
    lines.push("    return match pos {");
    for (let p = 0; p < layer.bindings.length; p++) {
      const b = layer.bindings[p];
      if (b.kind === "NONE") continue;
      const posStr = `${p}usize`.padStart(7);
      const kindStr = b.kind.padEnd(9);
      const codeStr = fmtHexU8(b.code).padStart(6);
      const modsStr = fmtHexU8(b.mods).padStart(6);
      lines.push(`        ${posStr} => mk_binding(${kindStr}, ${codeStr}, ${modsStr}), // ${b.source}`);
    }
    lines.push("        _ => mk_binding(NONE, 0u8, 0u8),");
    lines.push("    };");
    lines.push("}");
    lines.push("");
  }

  lines.push("pub fn binding(layer: usize, pos: usize) -> Binding ensures((result.kind != MOMENTARY && result.kind != MO_TOG) || result.code < 5u8) {");
  lines.push("    return match layer {");
  for (let l = 0; l < layers.length; l++) {
    lines.push(`        ${l}usize => layer_${l}_binding(pos),`);
  }
  lines.push("        _ => mk_binding(NONE, 0u8, 0u8),");
  lines.push("    };");
  lines.push("}");
  lines.push("");

  // Geometry lookup
  lines.push("pub fn geometry(pos: usize) -> Geometry {");
  lines.push("    return match pos {");
  for (let p = 0; p < geom.length; p++) {
    const g = geom[p];
    const posStr = `${p}usize`.padStart(7);
    const args = [g.w, g.h, g.x, g.y, g.rot, g.rx, g.ry]
      .map((v) => fmtI32(v).padStart(8))
      .join(", ");
    lines.push(`        ${posStr} => mk_geom(${args}),`);
  }
  lines.push("        _ => mk_geom(0i32, 0i32, 0i32, 0i32, 0i32, 0i32, 0i32),");
  lines.push("    };");
  lines.push("}");
  lines.push("");

  // Per-layer legend functions
  for (let l = 0; l < layers.length; l++) {
    const layer = layers[l];
    lines.push(`fn layer_${l}_legend(pos: usize) -> Slice[u8] {`);
    lines.push("    return match pos {");
    for (let p = 0; p < layer.bindings.length; p++) {
      const b = layer.bindings[p];
      if (b.legend.length === 0) continue;
      const posStr = `${p}usize`.padStart(7);
      lines.push(`        ${posStr} => ${escapeDerpString(b.legend)},`);
    }
    lines.push('        _ => "",');
    lines.push("    };");
    lines.push("}");
    lines.push("");
  }

  lines.push("pub fn legend(layer: usize, pos: usize) -> Slice[u8] {");
  lines.push("    return match layer {");
  for (let l = 0; l < layers.length; l++) {
    lines.push(`        ${l}usize => layer_${l}_legend(pos),`);
  }
  lines.push('        _ => "",');
  lines.push("    };");
  lines.push("}");
  lines.push("");

  return lines.join("\n");
}

function parseArgs(argv: string[]): { check: boolean; slimboardDir: string; outFile: string } {
  const scriptDir = import.meta.dir;
  let check = false;
  let slimboardDir = resolve(scriptDir, "../../slimboard");
  let outFile = resolve(scriptDir, "../src/layout.derp");

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--check") {
      check = true;
    } else if (arg === "--slimboard") {
      if (i + 1 >= argv.length) throw new Error("Missing value for --slimboard");
      slimboardDir = resolve(argv[++i]);
    } else if (arg === "--out") {
      if (i + 1 >= argv.length) throw new Error("Missing value for --out");
      outFile = resolve(argv[++i]);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { check, slimboardDir, outFile };
}

function main(): void {
  const { check, slimboardDir, outFile } = parseArgs(process.argv.slice(2));
  const shieldDir = join(slimboardDir, "boards", "shields", "slimboard");
  const keymapPath = join(shieldDir, "slimboard.keymap");
  const layoutPath = join(shieldDir, "slimboard-layouts.dtsi");

  if (!existsSync(keymapPath)) {
    throw new Error(`Keymap file not found: ${keymapPath}`);
  }
  if (!existsSync(layoutPath)) {
    throw new Error(`Physical layout file not found: ${layoutPath}`);
  }

  const keymapSrc = readFileSync(keymapPath, "utf8");
  const layoutSrc = readFileSync(layoutPath, "utf8");

  const map = parseKeymap(keymapSrc);
  const layers = map.layers;
  const geom = parsePhysicalLayout(layoutSrc);
  const generated = generateDerp(map, geom);

  if (check) {
    if (!existsSync(outFile)) {
      throw new Error(`Check failed: output file does not exist: ${outFile}`);
    }
    const current = readFileSync(outFile, "utf8");
    if (current !== generated) {
      throw new Error(`Check failed: ${outFile} is out of date. Re-run tools/import-layout.ts.`);
    }
    console.log(
      `OK: ${outFile} matches slimboard (${layers.length} layers x ${geom.length} keys = ${layers.length * geom.length} bindings).`,
    );
    return;
  }

  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, generated, "utf8");
  console.log(
    `Generated ${outFile} (${layers.length} layers x ${geom.length} keys = ${layers.length * geom.length} bindings).`,
  );
}

try {
  main();
} catch (err) {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`import-layout error: ${msg}`);
  process.exit(1);
}

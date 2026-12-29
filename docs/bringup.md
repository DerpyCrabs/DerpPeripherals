# Hardware bring-up and ZMK recovery

## Preparation

* Keep a backup input method available; once the dongle leaves ZMK, the ZMK halves cannot communicate with it until flashed or restored.
* Keep an offline backup of your original ZMK UF2 archive and a secure copy of `.local/pairing.bin`.
* Run `bun run recovery` to verify imported recovery images. To import the three ZMK UF2 files from an archive into `.local/recovery` (checked against SHA-256 hashes in [tools/recovery.json](../tools/recovery.json)):

```sh
recovery_dir=$(mktemp -d)
unzip /path/to/zmk-firmware.zip 'slimboard_*-seeeduino_xiao_ble-zmk.uf2' -d "$recovery_dir"
bun run recovery --import "$recovery_dir"
```

## Updating a running keyboard

Start with the dongle using [host-triggered UF2 entry](bootloader.md#entering-uf2-from-the-host) and wait for it to return as a USB HID keyboard. To update each half, connect USB-C to that half and press its layer-3 `BOOT` key ([docs/slimboard.md](slimboard.md)) while the battery remains connected. Flash one board at a time and verify the role before passing `--write`. Double-Reset is only needed for initial flashing or recovery when software entry is unavailable.

## Initial flash procedure

1. **Dongle first.** Connect the dongle directly over a data-capable USB-C cable, double-tap Reset, and mount the `XIAO-SENSE` UF2 volume.
2. Run `bun run flash dongle` and `bun run restore dongle` (dry-run). Confirm the role, mount path, `App Flash` bounds, and [INFO_UF2.TXT](bootloader.md#identification). Only one matching UF2 volume may be mounted at a time.
3. Run `bun run flash dongle --write`. Wait for the UF2 volume to disconnect and the device to re-enumerate as `1209:0001 DerpPeripherals Dongle` (note: Linux commonly reports `EIO` when the UF2 bootloader immediately reboots on final block write; never retry blindly without checking USB enumeration first).
4. Verify [HID Feature Reports 3 and 4](diagnostics.md): confirm USB state `0x03` (mounted, ready), increasing `uptime_ms`, and `fault_reason == 0x00`.
5. **Left half.** Leave the dongle plugged in. Connect USB-C to the left half, double-tap Reset, dry-run `bun run flash left` and `bun run restore left`, then run `bun run flash left --write`. Unmount, disconnect USB-C, power from battery, press Reset once, and verify typing and incrementing `accepted` counters on the dongle.
6. **Right half.** Repeat with role `right`. Verify outer keys (e.g. Q and P) to rule out mirrored columns, and test cross-half chords (Right Shift + Left Q, then plain Q).

## Hardware bring-up log

### Dongle bring-up

Flashed onto `XIAO-SENSE` (UF2 0.6.1, S140 7.3.0) after verifying the installed ZMK payload matched the recovery image byte-for-byte.

* Board rebooted cleanly and enumerated as `1209:0001 DerpPeripherals Dongle` (USB HID Keyboard).
* Re-entered UF2 via double-Reset (read-only): `INFO_UF2.TXT` unchanged, all 160 UF2 blocks (`0x27000..0x30FFF`, 40,960 bytes) matched byte-for-byte, and the remaining 757,760 bytes up to `0xEA000` were untouched.
* After cold power cycle, Feature Reports 3 and 4 showed USB state `0x03`, `fault_reason = 0x00`, `stack_used = 2256 / 16384`, `reset_reason = 0x01` after flash and `0x00` after cold plug.

### Left half bring-up

Verified all 674 installed ZMK blocks matched the left recovery UF2, then flashed 86 blocks (`0x27000..0x2C5FF`, 22,008 bytes BIN). Read-only verification via double-Reset confirmed all 22,016 UF2 payload bytes and untouched flash through `0xEA000`. On battery power, tapping Q delivered clean input through the dongle with `accepted` incrementing cleanly, zero `duplicates`/`expired`/`rejected`/`radio_errors`/`usb_overflows`, and dongle stack peak at `3736 / 16384`.

### Right half bring-up

Verified all 674 installed ZMK blocks matched the right recovery UF2, then flashed 88 blocks (`0x27000..0x2C7FF`, 22,288 bytes BIN). Read-only verification confirmed all 22,528 UF2 payload bytes. On battery power, single keys and cross-half Shift+Q followed by unshifted Q produced exact case transitions with zero errors or stuck modifiers.

### Dongle combo-fix update

Updated dongle only (160 blocks) with sequential-typing combo fix. Verified all 160 blocks read-only and tested sequential `dk kd` typing in both directions without false combos.

### Host UF2 entry and ZMK filter updates

* Updated dongle with Feature 5 host UF2 entry (168 blocks, `0x27000..0x317FF`). `bun run bootloader dongle` detected Feature 5, USB state `0x03`, `fault_reason = 0x00`, idle stack `2272 / 16384`.
* Updated left half (87 blocks, `0x27000..0x2C6FF`) and right half (86 blocks, `0x27000..0x2C5FF`) with ZMK 5/5 ms integrator debounce. Verified cross-half typing and modifier release on battery power.

### Per-half telemetry update

Entered UF2 on the dongle via `bun run bootloader dongle --execute` (no button press) and on both halves via layer-3 `BOOT` over USB-C.

| Order | UF2 blocks | App flash range (inclusive) |
|---|---:|---|
| Dongle | 174 | `0x27000..0x31DFF` |
| Right | 92 | `0x27000..0x2CBFF` |
| Left | 91 | `0x27000..0x2CAFF` |

Feature 6 reported per-half counters and live battery readings (3.79 V left, 3.82 V right). Initial adaptive-power field observations recorded right-half hold expiries and retries during fades, motivating the fixed +8 dBm radio update below (see [modeling results](measurements.md#drops-under-one-way-link-loss)).

### Radio update

Flashed all three boards with fixed +8 dBm TX/reply power, queued tap recovery through one-way fades, and channel hopping.

| Board | UF2 blocks | App flash range (inclusive) |
|---|---:|---|
| Dongle | 173 | `0x27000..0x31CFF` |
| Right | 95 | `0x27000..0x2CEFF` |
| Left | 94 | `0x27000..0x2CDFF` |

Dongle returned with USB state `0x03`, `fault_reason = 0x00`, and both halves reporting `+8 dBm` TX and reply power. Initial verification accepted 165 states with zero `radio_errors`, `rejected`, `usb_overflows`, or new hold expiries, followed by multi-day daily-driver use without issues.

## Acceptance checklist

Test in an empty text buffer before daily use: verify all 42 switches against [docs/slimboard.md](slimboard.md), cross-half combos, both layer-3 chord orders, MT4 tap/hold, Shift+window chords, media keys, single-half disconnect (other half remains active; lost release clears via hold lease), node reboots, USB replug, and optional USB Suspend with wake enabled and disabled.

## Restoring ZMK

Connect each modified board over USB-C, double-tap Reset, dry-run `bun run restore <role>` (`dongle`, `left`, or `right`), then run with `--write`. Wait for reboot before moving to the next board. Never use `settings_reset`, bootloader update UF2s, or addresses outside `[0x27000, 0xEA000)`.

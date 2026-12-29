# Slimboard reference

The reference hardware layout comes from [slimboard `choc`, `40a0384`](https://github.com/DerpyCrabs/slimboard/tree/40a038449265139d0ae5e96cda078dff0fb6e1a1). In [build.yaml](https://github.com/DerpyCrabs/slimboard/blob/40a0384/build.yaml), both halves are configured as peripherals, and the USB-powered dongle acts as central with a dummy matrix. The separate `settings_reset` build wipes ZMK NVS storage and is not needed for a normal restore.

## Board pinout

Verified against the [Slimboard shield](https://github.com/DerpyCrabs/slimboard/tree/40a0384/boards/shields/slimboard) and the [Zephyr XIAO BLE connector DTSI](https://github.com/zmkfirmware/zephyr/blob/dacab4875df72109b96cc8977547a0dc04875bcd/boards/arm/seeeduino_xiao_ble/seeed_xiao_connector.dtsi).

| Signal | XIAO | nRF52840 |
|---|---|---|
| Rows 0-3 | D10, D9, D8, D7 | P1.15, P1.14, P1.13, P1.12 |
| Left columns 0-5 | D1, D2, D3, D4, D5, D6 | P0.03, P0.28, P0.29, P0.04, P0.05, P1.11 |
| Right columns 6-11 | D6, D5, D4, D3, D2, D1 | P1.11, P0.05, P0.04, P0.29, P0.28, P0.03 |

Diodes are `col2row`, active high. Row inputs use internal pull-downs; column outputs have no pull resistors in the new driver (the original ZMK DTS also had `PULL_DOWN` on outputs). Top three rows span 12 positions left to right; the bottom thumb row uses columns 3-8, giving 21 switches per half. Physical key geometry and 12/24 degree thumb rotations come from `slimboard-layouts.dtsi`.

## Keymap semantics

The [keymap](https://github.com/DerpyCrabs/slimboard/blob/40a0384/boards/shields/slimboard/slimboard.keymap) defines 210 bindings across five layers. Position indices are zero-based.

`bun tools/import-layout.ts --check` validates physical geometry, all bindings, combo pairs/outputs, combo timeout, and hold-tap threshold against the Choc DTS. Run without `--check` to regenerate [src/layout.derp](../src/layout.derp). Unknown behavior options or unsupported macro steps fail validation.

* Two Left Ctrl keys at positions 24 and 36. Position 37 is Space, 38 and 39 are momentary number and symbol layers, 40 is Shift, and 41 is Super. Holding both layer keys activates layer 3 (F1-F12 and arrows). Each key retains the action resolved on press even if the first layer key is released before the second.
* Layer 1 provides Consumer Control media keys, Print Screen, and navigation. Layer 2 includes Ctrl+Print Screen. On layer 3, positions 36 and 41 trigger UF2 bootloader entry for the left and right halves respectively. Position 35 (`BT_CLR` in ZMK) resets active radio sessions without erasing pairing keys or NVS.
* On layer 1, position 12 is a hold-preferred behavior with a 200 ms threshold (MT4): tap toggles window layer 4, while hold or pressing another key activates it momentarily; a second tap exits. Position 37 on layer 4 acts as Shift, and the right half is transparent. Each `win_once` macro emits its chord and returns to the base layer. Matching [ZMK v0.3](https://github.com/zmkfirmware/zmk/blob/edf5c0814fd3ea202e43aad2d68fd32e882a518c/app/Kconfig), macro tap duration is 30 ms with a 15 ms inter-step pause.
* Four [combos](https://github.com/zmkfirmware/zmk/blob/edf5c0814fd3ea202e43aad2d68fd32e882a518c/app/src/combo.c) apply across all layers: `16+19` -> Enter, `15+20` -> Backspace, `13+22` -> Q, `14+21` -> P. The window is strictly under 50 ms. The first release ends the combo without emitting the second underlying key. A standalone tap on a combo key normally waits 50 ms, plus up to 20 ms of [delivery slack](protocol.md#cross-half-input-ordering) under radio contention.

## Window-manager bindings and ZMK history

Window layer chords target standard Omarchy/Hyprland bindings: Super+Left/Right moves focus (with Shift swaps windows), Super+1..7 switches workspaces, Super+W closes a window, Home restores width, T toggles floating, F toggles fullscreen, Alt+Super+F maximizes, J toggles split direction, L toggles workspace layout, Ctrl+Space switches keyboard layout, and Print Screen triggers region capture.

| Slimboard ZMK history | Observation | What to verify |
|---|---|---|
| `7ef18df..fb925e1`, `8212bf4` | Battery telemetry reverted while chasing wake failures off USB | Wake on every row without VBUS; first short tap after overnight idle |
| `a512cdd..8009369` | Tuned sleep, PM, and BLE intervals; kept +8 dBm TX | Measure idle current, retry cost, and dongle placement sensitivity separately |
| `920a407`, `9fb57d3..67b9b40` | Dual bootloader keys; sleep timeout raised 120 -> 300 -> 900 s, idle 5 -> 10 s | Test both halves after 10 s and 15 min idle, sleep boundary, and holds |
| `c071b6a`, `b6093f4` | Window layer and separate modifier-release HID report | Trace must emit Super+arrow, then Super alone, then release Super while preserving held Shift or second Ctrl |
| `4d5f3d2..9162db8` | Disabled dongle BLE advertising (`BT_PERIPHERAL=n`) | Independent reboot of each node and USB disconnect/reconnect |
| `52cb6b2`, `40a0384` | Omarchy bindings and one-shot window commands | Verify tap, hold, double-tap, transparency, and return to base layer |

ZMK's [hid_listener.c](https://github.com/zmkfirmware/zmk/blob/edf5c0814fd3ea202e43aad2d68fd32e882a518c/app/src/hid_listener.c) documents premature release of overlapping implicit modifiers, which motivated the cross-half modifier ordering regression tests.

# Interactive Slimboard simulator

Launch under Wayland from the repository root with `bun run interactive --seed 12345` (or directly via `derp run ui --release -- --seed 12345`). The UI is built with Rune from the sibling `../DerpL` repository and interacts only with in-process virtual devices by default.

* **Left-click** holds a switch until release; **right-click** pins it until the next right-click. While paused, both buttons toggle pin state (orange = pinned, green = momentary press).
* **Step buttons** (`+1 ms`, `+10 ms`, `+250 ms`) pause real-time playback and advance virtual time deterministically, making it easy to assemble sub-50 ms combos with a mouse. During continuous playback, per-tick delta is capped at 250 ms. For long runs and exact fuzz reproduction, use the [CLI simulator](../README.md).
* The top bar shows each half's state and active layers; key legends reflect resolved layer bindings including transparency. `LINK` resets radio sessions without wiping keys. `BOOT` triggers virtual UF2 entry on the target half when its virtual USB-C cable is connected.
* The **USB HID** panel shows modifier state and the last five host-received reports: ID `01` (modifiers + 14-byte NKRO bitmap) and ID `02` (Consumer Control).
* **Average current** averages from scenario start (0-500 uA bar, numeric readout unclamped) using the [energy model](measurements.md). `TX` includes retries.
* **Radio link** controls adjust data loss and ACK loss independently in 5% steps and one-way delay in 50 us steps. `Block channel` jams the active frequency until toggled off; `Block all traffic` simulates a full blackout. The mouse readout tracks `TX`, `RX`, delivered `USB` reports, and `Max gap`.

## Mouse and airtime reservation

Enable `1 kHz mouse` in `Radio link`, then toggle `Reserve slots` while pinning `W` and tapping `A`/`D` (or launch with `bun run interactive --reserved`). When the mouse is off, keyboard halves transmit without waiting for slots. `Hz avg` reports average delivered mouse reports per second since enabling the mouse or switching modes. For controlled benchmarks, see [mouse airtime slot reservation](measurements.md#mouse-airtime-slot-reservation).

## Half USB-C and BOOT entry

Right-click `Left` or `Right` in `Restart` to toggle virtual USB-C VBUS (marked `USB`). While paused, press both inner thumb keys (`MO1` + `MO3`) and the target half's `BOOT` key, stepping 10-20 ms between actions. With VBUS connected, the half enters `UF2`; without VBUS, the command is ignored.

## USB Suspend

Pause the window and right-click `USB connected` to suspend the virtual host with remote wakeup enabled. Press `Q`, step 10 ms twice, release `Q`, and step twice more: the button changes to `Accept wake request` while holding reports back. Left-click to resume and step 10 ms to observe `Q` and release arrive. Waiting >=120 ms after a wake request expires the buffered short tap. Suspend controls are disabled with `--uinput`.

## Recording and replay

```sh
bun run interactive --seed 207 --record target/contact.trace
bun run replay target/contact.trace
bun run interactive --replay target/contact.trace
bun run interactive --replay target/contact.trace --snapshot target/contact.png
```

Reproduce an issue in the window, press `Pause`, and close it cleanly; the trace is written with mode `0600`. Pausing preserves pinned switches on focus loss, whereas live mode releases them. Traces capture only virtual matrix events, simulator controls, virtual timestamps, and the active TOML profile.

`bun run replay` prints the exact end state (decimal HID usages), clears faults, releases switches, reconnects devices, runs one virtual second of recovery, and checks `empty_after_recovery`. Opening with `interactive --replay` starts paused at the end state so you can step forward. Neither `--record` nor `--replay` can be combined with `--uinput`.

### Text trace format

Text traces use LF line endings. Example where a `Super` release is lost during a blackout and cleared by the dongle's hold lease:

```text
DP-INPUT1 7
---
0 down 41
15000 blackout 1
15001 up 41
220000 end 0
```

Line 1 gives format version and seed; an optional full TOML profile sits between line 1 and `---`. Each command line is `<time_us> <op> <arg>`, terminated by `<time_us> end 0` (limits: 24 virtual hours, 200,726 bytes).

| Operations | Argument |
|---|---|
| `down`, `up` | Physical switch index `0-41` |
| `release`, `end` | `0` |
| `loss`, `ack_loss`, `duplicate`, `reorder`, `corrupt` | `0-10000` (hundredths of a percent) |
| `burst` | Number of consecutive transmissions dropped (up to `4294967295`) |
| `latency`, `jitter` | `0-250000` us one-way |
| `busy` | Bitmask of jammed channels (bits `0, 1, 2` = `2408, 2442, 2476` MHz) |
| `blackout`, `mouse`, `reserve`, `usb` | `0` = off, `1` = on |
| `suspend` | Suspend USB polling (`1` = remote wake allowed, `0` = disallowed) |
| `resume` | `0` (host-initiated resume) |
| `vbus` | Half USB-C bitmask (`0` = none, `1` = left, `2` = right, `3` = both) |
| `reset`, `power_off`, `power_on` | `0` = left, `1` = right, `2` = dongle |

## Headless snapshots and view check

`bun run interactive --check-view target/interactive.png` runs a Super+arrow window-layer check offscreen in Rune, verifies layout/restarts, and saves a snapshot under 1 kHz mouse load with `8` held. `--snapshot target/idle.png` saves the initial idle frame. Both work without Wayland and never inject OS input.

## Optional Linux uinput output

**Only for intentional testing of desktop shortcuts**, `bun run interactive --uinput` creates a virtual keyboard via [libevdev](https://www.freedesktop.org/software/libevdev/doc/latest/group__uinput.html) (requires write access to `/dev/uinput`). Output is active only while the simulator window is focused, running, and virtually connected to USB; losing focus, pausing, or disconnecting releases all keys cleanly, and exiting destroys the virtual device. Physical keyboards are never opened.

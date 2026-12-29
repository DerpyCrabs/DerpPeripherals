# DerpPeripherals

Bare-metal wireless split keyboard firmware for Slimboard Choc running on three Seeed Studio XIAO nRF52840 boards (left half, right half, and USB dongle). Each half scans 21 switches and transmits authenticated matrix snapshots over a custom 2.4 GHz radio protocol. The USB dongle handles combos, all five layers, macros, keyboard NKRO, and Consumer Control HID reports.

The core state machines are written in DerpL and shared between Linux simulation and ARM Cortex-M4F firmware. On the microcontroller there is no heap allocation, no RTOS (no Zephyr), no Bluetooth/BLE stack, and no ZMK runtime dependency.

**All three boards ([dongle](docs/bringup.md#dongle-bring-up), [left half](docs/bringup.md#left-half-bring-up), and [right half](docs/bringup.md#right-half-bring-up)) are flashed and verified on hardware.** See [STATUS.md](STATUS.md) for current milestones and open items.

**Upgrade order:** when updating from builds without per-half telemetry, flash the dongle first, then each half individually, while preserving the existing pairing keys. Run `bun run diagnostics --sudo` to inspect [link counters and battery voltage](docs/diagnostics.md) during normal battery-powered typing.

## Quick start on Linux

This repository expects sibling checkouts `../DerpL` (with [Cortex-M4F support](https://github.com/DerpyCrabs/DerpL/commit/07568ad43bc2701440231b97710fb3f4a38816a7)) and, for layout verification, `../slimboard` on branch [choc](https://github.com/DerpyCrabs/slimboard/tree/40a038449265139d0ae5e96cda078dff0fb6e1a1). After updating the compiler, rebuild it in `../DerpL`.

```sh
cd ../DerpL
compiler/build.sh
cd ../DerpPeripherals
bun install --frozen-lockfile
bun run test
bun run simulator --seed 12345
```

Bun scripts automatically resolve `../DerpL/bin/derp` and `std`. To override them, set `DERP` and `DERP_STD_DIR`. To invoke the compiler directly:

```sh
export PATH="$PWD/../DerpL/bin:$PATH"
export DERP_STD_DIR="$PWD/../DerpL/std"
derp test --seed 12345 --sanitize
derp run . --release -- simulator --seed 12345
```

| Command | Result |
|---|---|
| `bun run simulator --seed 7 --fuzz 65536 --record target/run7.trace` | Deterministic fault injection, events, and a replayable trace file |
| `bun run replay target/run7.trace` | Replay a recorded trace on the same revision without the original generator |
| `bun run interactive` | [Rune simulator window](docs/interactive.md) with switches, layers, virtual clock, modeled current, radio state, and HID reports |
| `bun run interactive --record target/contact.trace` | Record virtual switch presses, timing, and radio controls into a [text trace](docs/interactive.md#recording-and-replay) |
| `bun run interactive --replay target/contact.trace` | Resume a recorded interactive session paused at the end state |
| `bun run benchmark --seed 12345` | Latency percentiles, retries, collisions, and Linux simulator runtime |
| `bun run benchmark --reserved --seed 12345` | Same workloads with [mouse airtime slot reservation](docs/measurements.md#mouse-airtime-slot-reservation) enabled in the simulator |
| `bun run stress --seed 37267599444` | 630,640 checks covering idle wake, combos, MT4, holds, cross-half modifier ordering, 1 kHz mouse contention, and USB Suspend |
| `bun run energy --mah 100 --profile profiles/default.toml` | Per-half daily charge model across seven workloads (example: 100 mAh cell, 10 uA board overhead) |
| `bun run layout` | Verify all 210 bindings, geometry, combos, and behaviors against the Choc source keymap |
| `bun run build` | Cross-compile all three nRF52840 images and verify addresses, stack bounds, and instructions |
| `bun run bootloader dongle` | Check [USB UF2 bootloader entry](docs/bootloader.md#entering-uf2-from-the-host) support without rebooting |
| `bun run diagnostics` | Auto-detect a single dongle and print counters (use `bun run diagnostics --sudo` if hidraw requires root) |
| `bun run recovery` | Verify locally imported ZMK recovery UF2 images without touching hardware |
| `bun run verify` | Full software verification pipeline from unit tests through Unicorn ARM ELF execution |

`simulator`, `interactive`, `benchmark`, and `energy` accept `--profile FILE` with [calibration parameters](docs/measurements.md#calibration-without-rebuilding). [Trace recordings](src/recording.derp) embed the full parameter set and scenario length so replay does not depend on the original TOML file. Legacy traces without a header fall back to defaults. In [binary scenarios](src/scenario.derp), an 8-byte little-endian seed is followed by `(action, param, wait)` triples; omitted trailing bytes default to zero to support shrinking. Recovery invariants are checked after clearing faults and releasing all switches. `src/property_tests.derp` uses the DerpL generator and shrinking. Simulated mouse traffic is a separate 1 kHz transmitter whose packet losses are tracked independently from the keyboard.

## Full verification

Tested on Linux x86-64 with Clang/LLVM 23.1.7 (ARM target), LLD, Bun 1.5, Git, xz, and uv. Cross-compilation requires `clang`, `ld.lld`, `llvm-nm`, `llvm-objdump`, `llvm-objcopy`, and `llvm-readelf` (no ARM libc needed). Rune uses Wayland, Pixman, HarfBuzz, Fontconfig, FreeType, Vulkan, and libevdev; headless window checks do not require an active desktop session. For ARM emulation, `uv` provisions Python 3.11+ with pinned Unicorn and pyelftools versions.

On the first build, [tools/build.ts](tools/build.ts) fetches pinned revisions of nrfx, CMSIS, and TinyUSB into `.local/references`. You can pre-fetch them with `bun run build --deps`, after which `bun run verify --offline` and `bun run build --offline` work without network access.

`bun run verify` runs TypeScript tests, UF2 validation, Choc keymap verification, DerpL tests with sanitizers, 65,536-action record/replay, latency and energy benchmarks, offscreen Rune checks, ARM cross-compilation, TinyUSB C-adapter tests with a stub DCD under ASan/UBSan, and [Unicorn ARM ELF execution](tools/emulate.py). Outputs are written to `target/benchmark.csv`, `target/energy.csv`, and `target/interactive.png`. Verification never opens physical input devices, flashes UF2 files, or launches a live GUI.

## Firmware images and pairing

`build/` produces `slimboard_left.uf2`, `slimboard_right.uf2`, `slimboard_dongle.uf2`, plus ELF binaries with symbols, HEX, BIN, linker maps, stack tables, and a SHA-256 manifest. Targets compile with `thumbv7em-none-eabihf --freestanding --no-alloc`, constrained to the [bootloader application range](docs/bootloader.md).

**Keep built images private.** The first build generates `.local/pairing.bin` with two random 32-byte root keys: each half embeds its own key, and the dongle embeds both. Back up `.local/pairing.bin` securely if you want to rebuild compatible images later. Never upload flashed images or `.local/pairing.bin` to a public server, and do not mix boards from different pairing sets. Packets use HMAC-SHA256, HKDF-SHA256, and ChaCha20-Poly1305 from the DerpL standard library. Session handshakes and retry rules are documented in [docs/protocol.md](docs/protocol.md).

## Flashing hardware

All three roles run fixed +8 dBm TX power with queued tap recovery and automatic channel hopping (see [delivery policy](docs/protocol.md#delivery-policy)). Both host-triggered dongle UF2 entry and layer-3 half BOOT entry (over USB-C) are supported. Entering UF2 mode and writing an image remain separate explicit steps.

1. Keep a separate backup of your original ZMK UF2 images. `bun run recovery` verifies their SHA-256 hashes, flash range, and UF2 framing. [Import and restore](docs/bringup.md) do not require `settings_reset`.
2. Run `bun run verify`. Software checks do not confirm the bootloader version or physical board role; follow the pre-flash checks in [docs/bringup.md](docs/bringup.md).
3. Run `bun run flash <role>` to pre-check a flash or `bun run restore <role>` to pre-check restoring ZMK (`role` is `dongle`, `left`, or `right`). Both commands are dry-run by default and require `--write` to copy a UF2 file.

## Documentation

* [Pinout, keymap, behaviors, and Omarchy bindings](docs/slimboard.md)
* [Architecture boundaries and acceptance criteria](docs/architecture.md)
* [Hardware bring-up, IRQ, radio, USB, and verification limits](docs/hardware.md)
* [Latency benchmarks, energy model, and physical measurement plan](docs/measurements.md)
* [USB HID diagnostics without SWD](docs/diagnostics.md)
* [Bootloader contract and UF2 entry](docs/bootloader.md)
* [Radio protocol v1](docs/protocol.md)
* [Interactive Rune simulator](docs/interactive.md)
* [Hardware bring-up and recovery procedure](docs/bringup.md)

## License

[MIT](LICENSE)

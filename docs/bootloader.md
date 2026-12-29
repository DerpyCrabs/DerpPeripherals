# XIAO nRF52840 bootloader contract

The three ZMK recovery UF2 images start at `0x27000`, use family ID `0xADA52840`, and write 256-byte blocks. Before flashing any board for the first time, each recovery image was compared byte-for-byte against the installed ZMK application payload.

## Allowed flash range

| Start | End (exclusive) | Purpose |
|---|---|---|
| `0x00000` | `0x01000` | MBR |
| `0x01000` | `0x27000` | SoftDevice S140 7.x |
| `0x27000` | `0xEA000` | Only allowed application range (780 KiB) |
| `0xEA000` | `0xEC000` | Two reserved DFU pages |
| `0xEC000` | `0xF4000` | ZMK settings storage (including saved bonds) |
| `0xF4000` | `0x100000` | Bootloader, config, MBR params, and settings |

The installer verifies SHA-256 and every UF2 block before touching a device. It accepts only the [nRF52840 application family ID](https://github.com/adafruit/Adafruit_nRF52_Bootloader/blob/c5c0ae3f56d06f78173e6908b2eff86d70375ba7/src/usb/uf2/uf2cfg.h) `0xADA52840`. Bootloader update family `0xD663823C`, out-of-range blocks, gaps, and overlaps are rejected. Dry-run checks print inclusive `App Flash` bounds and `INFO_UF2.TXT` fields.

[Zephyr for ZMK](https://github.com/zmkfirmware/zephyr/blob/dacab4875df72109b96cc8977547a0dc04875bcd/boards/arm/seeeduino_xiao_ble/seeeduino_xiao_ble.dts) places the application at `0x27000` and storage at `0xEC000` (do not use the gap after `0x26000`). The [Adafruit bootloader build](https://github.com/adafruit/Adafruit_nRF52_Bootloader/blob/c5c0ae3f56d06f78173e6908b2eff86d70375ba7/CMakeLists.txt#L263-L273) reserves 10 pages of 4096 bytes below `0xF4000`, setting [USER_FLASH_END](https://github.com/adafruit/Adafruit_nRF52_Bootloader/blob/c5c0ae3f56d06f78173e6908b2eff86d70375ba7/src/usb/uf2/uf2cfg.h) to `0xEA000`. Because the bootloader permits some writes below the app start address, every block is validated before copying. `CURRENT.UF2` may include SoftDevice and is not suitable for flashing as an application image.

[On boot](https://github.com/adafruit/Adafruit_nRF52_Bootloader/blob/c5c0ae3f56d06f78173e6908b2eff86d70375ba7/src/main.c#L198-L228), the bootloader disables any active SoftDevice. The Cortex-M application provides an 8-byte-aligned MSP in `0x20000000..0x20040000`, a Thumb-bit Reset vector, a vector table at `0x27000`, and initializes `VTOR`, `.data`, `.bss`, and `CPACR` before FPU use. Double-Reset and bootloader NOINIT locations follow the [bootloader RAM map](https://github.com/adafruit/Adafruit_nRF52_Bootloader/blob/c5c0ae3f56d06f78173e6908b2eff86d70375ba7/linker/nrf52840.ld). In Unicorn ELF tests, UICR is read-only and any NVMC write fails the test.

### Pre-flash UF2 bounds

Across the fixed +8 dBm build and the three local ZMK recovery UF2 files (2580 blocks total), every file starts at `0x27000` and stays well below `0xEA000`:

| Role | Firmware blocks | Firmware last byte | ZMK blocks | ZMK last byte |
|---|---:|---:|---:|---:|
| Left | 94 | `0x2CDFF` | 674 | `0x511FF` |
| Right | 95 | `0x2CEFF` | 674 | `0x511FF` |
| Dongle | 173 | `0x31CFF` | 870 | `0x5D5FF` |

Even rounded up to a 4096-byte page boundary, the highest byte written is `0x5DFFF`.

## Reset and UF2 entry

During a normal UF2 write, [the bootloader](https://github.com/adafruit/Adafruit_nRF52_Bootloader/blob/c5c0ae3f56d06f78173e6908b2eff86d70375ba7/lib/sdk11/components/libraries/bootloader_dfu/bootloader.c#L258-L267) updates application metadata on page `0xFF000`. Firmware UF2 files never address that page. Keep power connected and do not press Reset during flashing.

In [bootloader 0.6.1](https://github.com/adafruit/Adafruit_nRF52_Bootloader/blob/c5c0ae3f56d06f78173e6908b2eff86d70375ba7/src/main.c#L109-L132), the double-Reset window is 500 ms. The magic word `0x87EEB07C` at offset `+0x200` switches the board to single-Reset UF2 mode; both the packer and installer reject any image containing it. At startup, firmware clears the observed [RESETREAS](diagnostics.md) bits so a prior Reset button press does not affect subsequent software resets.

To enter UF2 on a half without pressing Reset, the half accepts a `BOOT` command inside an authenticated ACK. If USB-C VBUS is present on that half, it writes `0x57` to `GPREGRET` and triggers `SYSRESETREQ`; on battery alone, the command is consumed without rebooting. Connect USB-C to the target half, keep the dongle plugged in, and press the layer-3 [BOOT key](slimboard.md) (position 36 for left, 41 for right).

The hardware [WDT](https://docs.nordicsemi.com/r/bundle/ps_nrf52840/page/wdt.html) is intentionally left disabled because a software reset leaves it running across bootloader entry and could reset the chip mid-UF2 write. Fault handlers catch Cortex-M exceptions and DerpL traps; a hang without an exception requires physical Reset.

## Entering UF2 from the host

The dongle exposes authenticated UF2 entry via HID Feature Report 5. Double-Reset remains the fallback if the pairing file is lost or the application hangs.

1. Run `bun run bootloader dongle`. This reads sysfs only, never opens `hidraw`, and does not reboot the board.
2. When ready to pause keyboard input, run `bun run bootloader dongle --execute` (or add `--sudo` if `hidraw` requires root, which invokes only the DerpL client via `sudo -n`). It verifies there is a single matching dongle and waits up to 10 seconds for `2886:0045` on the same USB port without retrying.
3. Wait for `XIAO-SENSE` to mount, then dry-run `bun run flash dongle` and flash with `--write` as a separate step (see [docs/bringup.md](bringup.md)). A single Reset exits UF2 back to the installed application.

[tools/bootloader.ts](../tools/bootloader.ts) derives a 32-byte maintenance key from `.local/pairing.bin` via HKDF-SHA256 (empty salt, info `DerpPeripherals USB bootloader v1`) and passes it to [diagnostics/bootloader.derp](../diagnostics/bootloader.derp) over stdin. It never appears in CLI arguments, environment variables, USB packets, or half images.

In HID Report mode, the client reads Feature 5 on EP0. The dongle returns `DerpPeripherals/UF2!` plus 12 random bytes. The client replies with HMAC-SHA256 over all 32 bytes. [board/usb.c](../board/usb.c) consumes the challenge on the first attempt, enforces a <2 second deadline, and cancels on protocol change, Suspend, or disconnect. Upon valid HMAC with VBUS present, it writes [the Adafruit magic](https://github.com/adafruit/Adafruit_nRF52_Bootloader/blob/c5c0ae3f56d06f78173e6908b2eff86d70375ba7/src/main.c#L242-L263) `GPREGRET = 0x57` and issues `SYSRESETREQ`. Tested in Unicorn through `SYSRESETREQ` and verified on physical hardware.

## Identification

On double-Reset, all three boards enumerate as [Seeed XIAO nRF52840 Sense](https://github.com/Seeed-Studio/Adafruit_nRF52_Arduino/blob/667f05fdaafd01a05d8027d7dbbf1f4e0b137047/boards.txt#L110-L143) (`2886:0045`, volume `XIAO-SENSE`) with identical `INFO_UF2.TXT`:

| Field | Value |
|---|---|
| UF2 Bootloader | `0.6.1` |
| Model | `Seeed XIAO nRF52840` |
| Board-ID | `Seeed_XIAO_nRF52840_Sense` |
| SoftDevice | `S140 version 7.3.0` |
| Date | `Nov 12 2021` |

The standard non-Sense XIAO Board-IDs (`Seeed_XIAO_nRF52840` and `nRF52840-SeeedXiao-v1`) with S140 7.3.0 are also recognized; unknown Board-IDs, Plus variants, or missing S140 are rejected. Because the UF2 volume name does not distinguish dongle, left, and right boards, connect only one board in bootloader mode at a time and pass the explicit role (`dongle`, `left`, or `right`).

To restore ZMK, enter UF2 via double-Reset and write the matching original ZMK application UF2 (`bun run restore <role> --write`). Do not use `settings_reset`, bootloader update UF2s, SoftDevice images, or full-chip HEX files without SWD recovery access.

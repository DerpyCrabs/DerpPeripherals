# XIAO BLE hardware path

## Startup and fault handling

The [application flash map](bootloader.md) and [linker script](../board/xiao.ld) leave the bottom 32 KiB of RAM for bootloader/runtime metadata and reserve 16 KiB at the top for MSP. Startup disables interrupts, initializes SP, paints the stack watermark, sets `VTOR`, copies `.data`, zeroes `.bss`, and calls [Nordic SystemInit](https://github.com/nordicsemi/nrfx/blob/5822caf07442042310103c391dd91cbcaaaa1beb/bsp/stable/mdk/nrf52/system_nrf52.c). MDK options that write NFC, Reset, UICR, or debug registers are disabled. Fault handlers record the cause in `.noinit` at `0x2003BFF8` just below the stack and reset the SoC. Because the [bootloader](https://github.com/adafruit/Adafruit_nRF52_Bootloader/blob/c5c0ae3f56d06f78173e6908b2eff86d70375ba7/linker/nrf52840.ld) places its `.data`/`.bss` starting at `0x20008000`, the emulator intentionally clobbers 4 KiB there on restart to catch misplaced persistent state.

On a repeated fault with VBUS present, firmware requests UF2 mode. On battery, it performs a software reset; on the next boot, before peripheral init, it disables `SENSE`, clears both GPIO latches, re-checks VBUS, and enters System OFF if USB is still absent. This prevents entering System OFF mid-[EasyDMA](https://docs.nordicsemi.com/r/bundle/ps_nrf52840/page/power.html) or immediately waking from [DETECT](https://docs.nordicsemi.com/r/bundle/ps_nrf52840/page/gpio.html). Physical Reset or plugging in USB recovers the board. Normal idle sleep always uses System ON.

In [board/platform.derp](../board/platform.derp), register addresses come from SVD, MMIO accesses are volatile, and memory barriers separate CPU and EasyDMA. IRQs set bits in a 32-bit atomic word; sleep entry runs under `PRIMASK` with a final pending check before `DSB`, `WFI`, and `ISB`. See [Cortex-M4 CMSIS](https://arm-software.github.io/CMSIS_5/Core/html/group__intrinsic__CPU__gr.html), the [nRF52840 datasheet](https://files.seeedstudio.com/wiki/XIAO-BLE/nrf52840_datasheet.pdf), and the [Seeed XIAO schematic](https://files.seeedstudio.com/wiki/XIAO-BLE/Res/260828_XIAO_nRF52840.pdf).

## Keyboard halves

Normal sleep is System ON with RAM retention so the radio session survives idle periods without passing through Reset and the bootloader. DC/DC is enabled, RGB LEDs are off, and the charge-current pin `P0.13` is left untouched.

* **Idle wake:** no periodic polling while idle. `RTC1` tracks overflow without an IRQ to refresh [time anchoring](protocol.md#cross-half-input-ordering); `TICK` routing is explicitly cleared on boot. All six columns stay driven high so any rising row edge triggers `GPIOTE PORT`. On wake, `IN` and `LATCH` are re-read. Startup clears only inherited `SENSE` and `LATCH` bits without disturbing unrelated pin directions/pulls. `LDETECT` latches brief pulses per [nRF52840 Anomaly 277](https://docs.nordicsemi.com/r/bundle/errata_nrf52840_rev1/page/err/nrf52840/rev1/latest/anomaly_840_277.html).
* **Matrix scan and debounce:** active scanning drives one column at a time with at least 5 us settle delay between columns. [src/matrix.derp](../src/matrix.derp) matches the [ZMK v0.3 integrator](https://github.com/zmkfirmware/zmk/blob/edf5c0814fd3ea202e43aad2d68fd32e882a518c/app/module/lib/zmk_debounce/debounce.c#L30-L58) at 1 ms scan intervals (5/5 ms press/release threshold). Timing uses `RTC1` on the 32.768 kHz crystal; post-`STOP`/`CLEAR` 64 us waits use bounded 64 MHz instruction loops rather than `SysTick` because [SysTick stops during WFI without a debugger](https://devzone.nordicsemi.com/cfs-file/__key/support-attachments/beef5d1b77644c448dabff31668f3a47-baf6f1ce0d0c45d6ae1ee7b66c9cd542/nRF52840_5F00_PS_5F00_v1.8.pdf#page=19).
* **HFXO and RNG:** HFXO starts in parallel with debounce. The bias-corrected [RNG](https://docs.nordicsemi.com/r/bundle/ps_nrf52840/page/rng.html) fills two 12-byte blocks in a single run and stops at 24 bytes; `VALRDY` reads `VALUE` before clearing the event. Shared access uses `IrqSpinMutex`, while hashing runs with interrupts enabled. Retries reuse sealed ciphertexts without consuming extra entropy.
* **Radio:** [board/radio.derp](../board/radio.derp) uses Nordic 2 Mbps mode with DPL, 16-bit preamble, 5-byte address, 6+3-bit header, CRC16, and 32-byte payloads. All three roles configure `TXPOWER = +8 dBm` at init (verified on every TX in Unicorn). Each pairing set derives isolated uplink and downlink addresses. EasyDMA owns a single static buffer at a time; stale completions during a new TX are ignored. Dongle reply delays are >=120 us (`ACK`) and >=760 us (`CHALLENGE`); half RX windows are 1100 us (`STATE`) and 1650 us (`HELLO`).

### On-board SPI NOR flash

XIAO BLE boards ship with either GD25Q16 (`c8 40 15`) or P25Q16H (`85 60 15`) on `P0.20..25` (MOSI 20, SCK 21, WP# 22, HOLD# 23, MISO 24, CS# 25).

[board/nor.derp](../board/nor.derp) skips the bus if QSPI is already active, leaves CS# high on the dongle, and on the halves reads JEDEC ID (`0x9F`) once over SPI mode 0. Only on an exact match with either known ID does it issue Deep Power-Down (`0xB9`), with no writes, erases, or status changes. [Zephyr's QSPI driver](https://github.com/zmkfirmware/zephyr/blob/dacab4875df72109b96cc8977547a0dc04875bcd/drivers/flash/nrf_qspi_nor.c#L725-L743) releases DPD automatically if ZMK is restored. On [Puya P25Q16H](https://files.seeedstudio.com/wiki/github_weiruanexample/Flash_P25Q16H-UXH-IR_Datasheet.pdf#page=9), standby vs DPD is typically 18 uA vs 0.6 uA (~0.418 mAh/day).

### Radio and USB servicing

In [board/dongle.derp](../board/dongle.derp), transmitting a reply to a valid frame takes priority over the USB task queue while keeping USB interrupts enabled.

[RSSI sampling](https://docs.nordicsemi.com/r/bundle/ps_nrf52840/page/radio.html) runs in RX after `READY` and `START` and stops on `DISABLED`. Because consecutive CRC failures can cut off RSSI samples, the [windowed error counter](protocol.md#delivery-policy) operates independently. Unicorn verifies channel hopping from 2408 -> 2442 -> 2476 MHz under CRC bursts and strong background interference, as well as overlapping transmissions from both half ELFs.

### Battery voltage sensing

On the halves ([board/battery.derp](../board/battery.derp)), `P0.14` is initialized with `OUT = 0` before switching to open-drain `S0D1` and held low continuously, avoiding the [overvoltage risk on P0.31](https://wiki.seeedstudio.com/battery_charging_considerations/) if `P0.14` is driven high. `P0.31` has digital input and pulls disabled. The XIAO BLE 1 MOhm / 510 kOhm divider draws ~2.52 uA continuously at 3.8 V.

[SAADC](https://docs.nordicsemi.com/r/bundle/ps_nrf52840/page/saadc.html) samples `AIN7` at 12-bit, 0.6 V reference, 1/6 gain, 40 us acquisition time (~338 kOhm source impedance), averaging four samples in `BURST` mode via EasyDMA into a dedicated RAM word. The main loop services `STARTED`, `END`, and `STOPPED` non-blockingly with a 1.2 ms per-stage timeout and then disables SAADC.

## USB and diagnostics

[board/usb.c](../board/usb.c) wraps [TinyUSB](https://github.com/hathach/tinyusb/tree/fcbfb48ea8a3d46a0927d73b25bb93aad926d7de) with interrupt-driven deferred handling. VBUS removal stops the radio first because TinyUSB releases the shared HFXO.

A single HID interface exposes interrupt IN endpoint `0x81` at 1 ms polling. [src/endpoint.derp](../src/endpoint.derp) queues state changes and resync reports without idle repetition: Boot protocol sends 8 bytes without report ID; Report protocol sends ID 1 (modifiers + 112-bit NKRO bitmap) or ID 2 (Consumer Control). VID/PID [1209:0001](https://pid.codes/1209/0001/) is a prototype-only ID.

Feature reports on EP0:
* **Feature 3 (v2):** 36 bytes of dongle status, counters, and boot `RESETREAS` (refreshed every ~250 ms while USB is active).
* **Feature 4:** 4-byte `dp_stack_used()` peak stack watermark.
* **Feature 5:** authenticated [host-triggered UF2 entry](bootloader.md#entering-uf2-from-the-host).
* **Feature 6:** 60-byte [per-half link counters and battery telemetry](diagnostics.md#left-and-right-halves).

On `SET_PROTOCOL`, [board/usb_nrf.c](../board/usb_nrf.c) drains EasyDMA and aborts any stale EP1 packet following [nrfx `usbd_ep_abort`](https://github.com/NordicSemiconductor/nrfx/blob/5822caf07442042310103c391dd91cbcaaaa1beb/drivers/src/nrfx_usbd.c#L780-L843) while preserving `DATA0/DATA1`, then emits a clean resync in the new format.

### USB Suspend

On bus suspend, TinyUSB's [Nordic DCD](https://github.com/hathach/tinyusb/blob/fcbfb48ea8a3d46a0927d73b25bb93aad926d7de/src/portable/nordic/nrf5x/dcd_nrf5x.c) puts USBD into `LOWPOWER` while the dongle retains HFXO if remote wakeup is allowed. Remote wakeup waits at least 6 ms after Suspend before calling `tud_remote_wakeup` and applies [nRF52840 Anomaly 171](https://docs.nordicsemi.com/r/bundle/errata_nrf52840_rev1/page/err/nrf52840/rev1/latest/anomaly_840_171.html) where `nrf52_errata_171()` applies.

When remote wakeup is disabled, the dongle stops RX until host Resume. When enabled, [src/standby.derp](../src/standby.derp) duty-cycles RX for 2800 us every 12,500 us (22.4% duty cycle, ~1.16 mA RX contribution against the 2.5 mA [USB-IF Suspend limit](https://compliance.usb.org/index.asp?UpdateFile=Electrical); physical VBUS current still requires bench measurement). A valid keyboard frame extends continuous RX up to 24 ms. If the host resumes within 120 ms, [src/endpoint.derp](../src/endpoint.derp) preserves the waking short tap and release.

## Verification bounds

Measured via `bun run verify --offline` with DerpL `07568ad` and LLVM 23.1.7 (sizes in bytes; static RAM excludes the 16,384-byte stack reserve):

| Role | Flash | Static RAM | Static stack bound | Peak stack in Unicorn | Largest frame |
|---|---:|---:|---:|---:|---:|
| Left | 23,948 | 88 | 3,864 | 2,264 | 1,368 |
| Right | 24,180 | 88 | 3,864 | 2,264 | 1,368 |
| Dongle | 44,240 | 1,232 | 8,712 | 3,800 | 1,984 |

* **Build verification:** checks ELF segments, entry points, 64 vectors, ABI, flash/RAM limits, zero unresolved symbols, `.stack_sizes` coverage (>=25% margin including IRQ and 8 FPU exception frames), and sleep/atomic/barrier instructions, then reconstructs BIN/HEX/UF2 and checks every block.
* **ARM emulation (`uv run tools/emulate.py --profile`):** runs all three real ARM ELFs from Reset in separate Unicorn Cortex-M4 instances, checking all 42 switches end-to-end to EP1, combos, BOOT keys, Feature 3/4/5, fault traps, radio collisions, and read-only enforcement on Flash/UICR/NVMC. A separate [USBD test](../tools/usbd.py) executes the compiled ARM TinyUSB driver.
* **TinyUSB host test (`bun tests/usb/run.ts`):** exercises the C USB adapter, descriptors, control transfers, reconnects, and TX failures under ASan/UBSan with a stub DCD.
* **What still requires bench testing:** arbitrary-instruction IRQ nesting, analog/crystal tolerances, physical VBUS/battery currents, and real USB host timing.

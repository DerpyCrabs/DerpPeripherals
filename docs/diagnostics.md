# USB diagnostics without SWD

Run from the repository root. Auto-detection expects exactly one matching dongle; an explicit `hidraw` path can also be passed.

```sh
bun run diagnostics
bun run diagnostics --sudo
bun run diagnostics /dev/hidrawN
```

If `/dev/hidraw*` requires root permissions, `--sudo` compiles the tool as a regular user and invokes only the read-only client through `sudo -n`. For an interactive password prompt, check `/sys/class/hidraw/hidraw*/device/uevent` and run:

```sh
derp build diagnostics/main.derp --release -o target/diagnostics
sudo -- "$PWD/target/diagnostics" /dev/hidrawN
```

[diagnostics/main.derp](../diagnostics/main.derp) opens only the specified node read-only with `O_NOFOLLOW`. It verifies the USB bus, prototype VID/PID `1209:0001`, product string, and expected HID report descriptor collections before requesting [HID Feature Reports](https://docs.kernel.org/hid/hidraw.html): Feature 3 (36-byte status and counters), Feature 4 (`u32` little-endian peak stack estimate), and optional Feature 6 (per-half state and telemetry). No key events, matrix masks, or typed text are exposed.

The dongle refreshes Features 3 and 6 on resync and roughly every 250 ms while USB is active. These reports are unavailable in USB Boot protocol. Reading diagnostics does not wake sleeping halves or send radio packets.

## Left and right halves

Normal battery-powered typing is enough to populate voltage readings. If `sample_age` is unknown, press a key on that half. When upgrading from older builds without telemetry, flash the dongle first so it recognizes extended STATE frames.

`left_half` and `right_half` maintain independent counters:
* `accepted`: new authenticated states accepted.
* `duplicates`: exact repeats of `STATE` and `HELLO` (including paired cold-start probes).
* `expired`: hold leases that hit 175 ms without a fresh state, causing the dongle to release that half's keys (not a count of lost characters).
* `radio_errors` and `rejected` are shared across both sides because corrupted frames cannot reliably identify a sender.

`last_state_age` is elapsed time since the last accepted state (large values during idle are normal). `sample_age` is elapsed time since the last ADC measurement, not since the report was read. A half samples battery voltage on first activity, on scanner-observed VBUS change, roughly once per minute during continuous typing, and on wake after RTC overflow; there is no periodic polling in idle.

`battery` is rounded to 10 mV. `estimated_percent` linearly interpolates between 3450 mV and 4200 mV following [ZMK's bounds](https://github.com/zmkfirmware/zmk/blob/edf5c0814fd3ea202e43aad2d68fd32e882a518c/app/src/battery.c#L38-L51); this is a rough voltage estimate that varies by cell. When `usb_vbus: present`, only voltage is shown because the charger affects the reading, and VBUS alone does not prove a battery is connected or charging. `unknown` is distinct from `0%`.

`half_tx_power` is the TX power when the last new `STATE` was built, and `reply_power` is the dongle's reply power (both `+8 dBm` on the fixed-power build). `reset_flags` carries the low four bits of `RESETREAS` (zero does not rule out brownout or bootloader clearing).

HID Feature 6 (60 bytes excluding report ID) consists of header `01 00 00 00` followed by two 28-byte little-endian records (left half first):

| Offset | Field |
|---|---|
| `0, 4, 8` | Three `u32` counters: `accepted`, `duplicates`, `expired` |
| `12, 16` | Two `u32` ages in ms: `last_state_age`, `sample_age` (`0xffffffff` = unavailable) |
| `20` | `u16` voltage in mV (`0` = unavailable) |
| `22, 23` | Half TX power and dongle reply power in dBm (`255` = unavailable) |
| `24` | Flags: bit 0 = VBUS present, bit 1 = telemetry present |
| `25` | Estimated battery percent (`255` = unavailable) |
| `26` | `u16` `RESETREAS` (`0xffff` until received) |

## Summary report

Only when Feature 4 is requested does the dongle scan the stack region for the first modified fill word. The measurement includes the request handler itself and can underreport if a function reserves stack space without writing it. The client validates ID, length, and `0 <= stack_used <= 16384`.

The dongle snapshots [RESETREAS](https://docs.nordicsemi.com/r/bundle/ps_nrf52840/page/power.html) after `SystemInit` and clears only the observed bits by writing 1s (e.g. `0x00000001` = pin reset, `0x00000004` = software reset). `fault_reason` is preserved across software reset in `.noinit` RAM if left intact by the bootloader.

## Output fields

| Field | Description |
|---|---|
| `version` | Report format version (expected `2`) |
| `channel` | Current radio channel (frequency in MHz = `2400 + channel`) |
| `usb_state` | USB bitmask (`mounted`, `ready`, `boot`, `suspended`, `resync`, `pending`, `stop_radio`, `wake_allowed`) |
| `reset_reason` | `POWER.RESETREAS` captured at dongle boot (multiple bits may be set) |
| `fault_reason` | Prior fault cause (`0x00` = none, `0xff` = `derp_trap`, `0xfe` = firmware exit, otherwise IPSR exception number) |
| `uptime_ms` | Dongle uptime in milliseconds (`u32` little-endian) |
| `accepted` | Accepted radio frames (`hub.accepted`) |
| `duplicates` | Duplicate frames (`hub.duplicates`) |
| `expired` | Expired hold leases (`hub.expired`) |
| `rejected` | Rejected frames (`hub.rejected`) |
| `radio_errors` | Radio receive errors (`radio.errors`) |
| `usb_overflows` | USB HID queue overflows (`hub.keys.usb.overflows`) |
| `stack_used` | Peak stack usage in bytes out of 16384 (`dp_stack_used()`, Feature 4) |

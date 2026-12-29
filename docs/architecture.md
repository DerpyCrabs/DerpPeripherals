# Architecture and acceptance criteria

## Boundaries

The shared DerpL core processes events given an explicit timestamp, switch mask, and packet bytes. It has no Linux libraries, dynamic allocation, OS, thread scheduler, or blocking waits. Two thin adapters sit on top: on Linux, virtual time advances directly to the next event; on XIAO, events are delivered by GPIO, RTC, RADIO, and USB interrupts. Debounce, retries, hold expiry, and HID report generation use the exact same code.

* Each half turns six column scans into a 21-bit mask, debounces every switch independently, and keeps a bounded ring queue of full matrix snapshots. While keys are held, it keeps scanning and refreshes hold liveness. When the confirmed matrix is empty, GPIO is the only wake source. System ON preserves RAM without passing through Reset; System OFF requires a cold boot and is excluded from normal idle sleep.
* The dongle maintains independent sessions for both halves, diffs snapshots, and tracks all 42 switch positions. Combos, layers, modifiers, macros, and the USB HID queue live here. Losing one half clears only its keys and dependent actions. On queue overflow, synchronizing the latest physical state takes priority over replaying stale history.
* On Linux, a simulated mouse transmitter sends coordinates on a third radio address every millisecond, and a separate USB IN model checks host polling rate and deltas. All mouse structures exist only in simulation.
* Firmware flashes through the existing UF2 bootloader, staying strictly inside the intersection of Zephyr's app partition and the [bootloader flash range](bootloader.md) `[0x27000, 0xea000)`. Nothing writes to UICR, the bootloader, SoftDevice, or ZMK settings storage.

## Radio

[Nordic ESB](https://github.com/nrfconnect/sdk-nrf/blob/2afeec80350b7c90b99abee0e3b1f60c7aebbeda/doc/nrf/protocols/esb/index.rst) defines a PTX -> PRX layout with addressed pipes, ACKs, and retries. The [NCS implementation](https://github.com/nrfconnect/sdk-nrf/blob/2afeec80350b7c90b99abee0e3b1f60c7aebbeda/subsys/esb/esb.c) configures DPL up to 32 bytes, 6-bit length and 3-bit S1 fields, big-endian header, no whitening, CRC16 including address, and a 16-bit preamble at 2 Mbps. A 2-bit PID and CRC do not prevent replay or spoofing, and preloaded ACK payloads cannot confirm that the current snapshot was processed. An authenticated application-level reply is required, so standard ESB receivers are not drop-in interchangeable.

[zmk-feature-split-esb](https://github.com/badjeff/zmk-feature-split-esb/blob/63800890d4e739fc6462fdc18ae1352ff0db20d6/src/split/esb/central.c) recovers when an already-held key is pressed again and supports channel switching. Here, a dropped release must also clear without waiting for another keypress, which is why full matrix snapshots and receiver-side hold leases are used. [UFA](https://github.com/aroum/ufa/tree/4068972dca3ad97f3e9bfcd614cfeefef99584e7) demonstrates Nordic ESB at 1000 Hz with PAW3395, and [Moudabella](https://github.com/badjeff/moudabella/tree/cebcd43b34dd3c9e695c6c01ac8332440be472fc) covers XIAO with PMW3610. Neither provides concurrent measurements for all three transmitters sharing airtime.

## Software gates before flashing

1. Verify [Slimboard](slimboard.md) against the Choc source keymap: all 42 positions, both layer-3 chord orders, combos, overlapping modifiers, and Super+arrow HID traces.
2. Verify the full virtual GPIO -> sleep -> radio -> USB path under drops, duplicates, reordering, queue overflow, and node restarts. After recovery and releasing all keys, the HID report must be empty, and replayed packets must not trigger actions.
3. Separate Linux simulator runtime, modeled latency, and physical latency. Targets for non-combo keys on a clean link are under 20 ms from sleep and roughly 1-2 ms excluding debounce. Combo and macro delays are reported separately.
4. Estimate daily charge for a given cell capacity and board leakage; after bench calibration, verify against a 30-day battery target. For a future 80 mAh mouse over 24 hours, the hard average current ceiling is 3.33 mA before degradation margin.
5. Verify ILP32 codegen, machine instructions, Flash, RAM, stack, vector tables, segments, and every UF2 block across all three roles, and keep a verified ZMK restore kit on hand.

Physical acceptance criteria include zero dropped taps and zero stuck keys during extended use (including disconnecting one node). Scan timing, TX power, jitter, real board leakage, and USB reliability require bench measurements on hardware.

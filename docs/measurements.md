# Benchmarks and energy model

## ZMK filter build

[src/matrix.derp](../src/matrix.derp) was verified exhaustively against the [ZMK integrator](https://github.com/zmkfirmware/zmk/blob/edf5c0814fd3ea202e43aad2d68fd32e882a518c/app/module/lib/zmk_debounce/debounce.c) at 5/5 ms thresholds and 1 ms scan steps: all 65,536 16-sample bit patterns from both initial states produced identical decisions.

Linux model, default profile, `bun run benchmark --seed 12345` (1024 taps per mode, contact close to virtual USB in us, zero drops or stray reports):

| Mode | Previous p50 | Current p50 | p95 | p99 | Max |
|---|---:|---:|---:|---:|---:|
| Warm session | 3,221 | 6,220 | 6,672 | 6,721 | 8,711 |
| Cold start | 4,518 | 6,220 | 6,672 | 6,720 | 6,732 |
| 15 min idle | 4,503 | 6,251 | 6,677 | 6,722 | 6,732 |
| Combo candidate | 52,566 | 55,566 | 56,010 | 56,052 | 56,060 |

In warm mode, 5 ms is the debounce integrator and 1.22 ms median is processing plus radio/USB delivery. In [Unicorn ARM emulation](../tools/emulate.py), dropping RF from 50-100 ms after `Q` previously lost subsequent `Space` or `W`; the current build delivers both press and release cleanly, along with 85 ms silent fades and dropped recovery probes.

In [4000 Q/I contention pairs](../src/contention_tests.derp) (skew up to 2.5 ms), max time to first report was 18,716 us without mouse load and 13,974 us with slot reservation. With unreserved 1 kHz mouse traffic, 45 first reports reached >=20 ms (max 25,372 us); the test asserts >=98% under 20 ms and full chord under 30 ms. Under USB Suspend, all 50,000 probes produced one wake request (max 19,989 us to wake request) and both reports after Resume.

## Latency breakdown

The historical baselines below (through `USB Suspend`) were collected prior to switching from 2 ms to 5/5 ms debounce on DerpL `07568ad` with `bun run benchmark --seed 12345` (1024 single taps across 9 modes and 1000 pairs across 4 simultaneous-input modes). `down_us` measures first contact close to expected virtual USB usage; `up_us` measures release to empty report. Jitter is `p99 - p50`.

In cold mode, the half resets and sleeps 15 virtual minutes before each tap. In warm mode, the session stays active. Idle runs simulate 15 minutes of silence without reset (with or without mouse motion starting 9-10 ms before the tap). Combo candidates are held 70 ms so the 50 ms decision fires. Interference mode injects 10% data loss, 15% ACK loss, 2% duplicates, and up to 90 us jitter.

| Mode (2 ms debounce baseline) | p50 down (us) | p95 | p99 | Max |
|---|---:|---:|---:|---:|
| Cold start | 4,518 | 5,161 | 5,224 | 5,248 |
| Warm session | 3,221 | 3,673 | 3,721 | 7,711 |
| After 15 min idle | 4,503 | 5,174 | 5,236 | 5,246 |
| After 15 min idle + waking mouse | 12,843 | 16,730 | 17,382 | 17,514 |
| Combo candidate | 52,566 | 53,010 | 53,052 | 53,060 |
| 1 kHz mouse, alternating halves | 3,997 | 7,900 | 12,592 | 13,711 |
| 1 kHz mouse, left only | 3,908 | 5,359 | 5,397 | 12,000 |
| 1 kHz mouse, right only | 3,908 | 5,383 | 7,087 | 12,000 |
| Interference | 3,339 | 4,993 | 5,415 | 13,711 |

On Linux x86-64, simulator runtime per press-release pair was 3,959 ns median (warm) and 9,495 ns (cold), or 79-97 ns per event.

Under alternating typing with unreserved 1 kHz mouse load, 47,835 of 51,197 mouse frames arrived (~934 Hz, max gap 5 ms), with zero net displacement error because accumulated coordinates recover skipped frames.

Across 4000 contention series covering all 1000 mouse phases (`Q+I` and `F+J -> Enter`, simultaneous and skewed up to 2.5 ms), zero presses, releases, or chords were lost. Cold simultaneous pairs under active mouse load:

| Outcome | p50 (us) | p95 | p99 | Max | >=20 ms (of 1000) |
|---|---:|---:|---:|---:|---:|
| Q and I simultaneous, first report | 15,029 | 18,676 | 18,716 | 18,726 | 0 |
| Both keys simultaneous | 16,029 | 19,676 | 19,716 | 19,726 | 0 |
| Enter simultaneous | 15,029 | 18,676 | 18,716 | 18,726 | 0 |
| Q and I skewed, first report | 12,598 | 16,911 | 18,901 | 19,728 | 0 |
| Both keys skewed | 13,628 | 18,276 | 22,803 | 25,408 | 22 |
| Enter skewed | 12,628 | 17,597 | 22,803 | 25,408 | 22 |

`bun run stress --seed 37267599444` ([src/chord_stress.derp](../src/chord_stress.derp)) runs 48,000 `F`/`J` sequences in both orders (0.5-6 ms overlap vs 4-10 ms gap across cold start, 2 s, and 15 min idle), producing 24,000 `Enter` combos and 24,000 separate key pairs with zero errors. A further 96,000 pairs vary seed, leading side, phase, skew, and timing jitter, plus 168,000 [modifier/layer ordering probes](../src/shortcut_workload.derp) (`Ctrl+I`, `Shift+Q`, `Super+Q`, cross-half `8`/`!`) with 0 ordering errors across all 312,000 trials:

| Conditions | First Q/I >=20 ms (of 12,000) | Full chord >=20 ms (of 24,000) | Max (us) |
|---|---:|---:|---:|
| Default profile | 5 | 12 | 22,852 |
| Default profile + mouse | 1 | 624 | 28,939 |
| Randomized timings | 4 | 81 | 26,369 |
| Randomized timings + mouse | 39 | 1,123 | 30,376 |

### Mouse airtime slot reservation

Virtual-time comparison on the default profile with clean RF:

```sh
mkdir -p target
bun run benchmark --seed 12345 > target/benchmark-default.csv
bun run benchmark --seed 12345 --reserved > target/benchmark-reserved.csv
grep -E '^# (mouse_1khz|gaming_mouse) |^mouse_1khz,down_us' target/benchmark-{default,reserved}.csv
```

| Workload | Default (USB / TX) | Reserved (USB / TX) | USB rate (Hz) | Max gap (ms) |
|---|---:|---:|---:|---:|
| 1024 alternating Q/I taps | 47,835 / 51,197 | 51,197 / 51,197 | 934.33 -> 1000 | 5 -> 1 |
| W held, A/D alternating | 292,106 / 300,005 | 300,005 / 300,005 | 973.67 -> 1000 | 5 -> 1 |

Typing p99 dropped from 12,592 us to 4,967 us (median 3,997 -> 4,049 us) and keyboard retries dropped from 813 to 0. In [src/simulation.derp](../src/simulation.derp), every 1000 us period reserves 0-209 us for the mouse, starts alternating half TX at 250 us, finishes ACK by 953 us, and leaves 41-47 us RX-ready margins. Physical mouse hardware still requires phase distribution and independent clock drift handling.

`bun run simulator --reserved --fuzz 65536 --seed 7654321 --record target/slots.trace` records the mode in header `DP-TRACE3R`.

### Recovery after idle

Across [28,000 idle-recovery scenarios](../src/chord_stress.derp), both halves sit idle for 15 virtual minutes (zero spurious events), followed by single keys, dongle-reset recovery, skewed pairs, and cross-half modifier chords (0 HID ordering errors):

| Input | Trials per mode | Max w/o mouse (us) | Max w/ mouse (us) | >=20 ms w/ mouse |
|---|---:|---:|---:|---:|
| Q or I | 3,000 | 5,247 | 17,242 | 0 |
| Same after dongle reset | 3,000 | 5,247 | 17,242 | 0 |
| Q/I or F/J pair | 3,000 | 19,029 | 28,868 | 85 |
| Ctrl, Shift, Super, MO chords | 5,000 | 15,171 | 22,938 | 12 |

An alternative that probed the old session with an empty snapshot instead of full `HELLO` lowered single-key latency (4,498 -> 3,233 us) but caused 711/5000 chord ordering failures under mouse load, so full handshake after long idle was retained.

### Combo boundary and hold

[src/chord_workload.derp](../src/chord_workload.derp) tests 224,000 `F`+`J` pairs held 32 ms across both orders, four session states, mouse on/off, 1000 phases, and 14 skews from 35 to 60 ms (including 49,999, 50,000, and 50,001 us) with zero deviations. Another 6,400 trials inject 10-160 ms blackouts during a hold: all 3,840 blackouts <=90 ms stayed continuous; in 1,194 of the remaining 2,560 cases the 175 ms safety lease released the key and cleanly re-synced within 22,935 us upon link return. Three-ELF Unicorn tests also verify 49/51/60 ms `F`+`J` skews and 90 ms mid-hold blackouts.

### MT4 window layer

Matching [ZMK hold-preferred](https://github.com/zmkfirmware/zmk/blob/edf5c0814fd3ea202e43aad2d68fd32e882a518c/app/src/behaviors/behavior_hold_tap.c#L338-L355), another keypress selects hold immediately; otherwise scanner debounce timestamps are compared against 200 ms. Across 10,240 trials (155-228 ms hold durations, 80 phases, mouse on/off, dropped frames, and 24 ms blackouts), all decisions matched scanner timestamps (verified on ARM in Unicorn as well).

### USB Suspend

50,000 stress trials cover all 12,500 1-us RX phases for cold and warm `Q`/`I` taps (11 ms press, host Resume at 60 ms): 0 missed taps, worst-case contact-to-wake-request 16,269 us (excluding OS resume latency). In Unicorn ARM emulation over one idle second with remote wake enabled, RX stayed active 224,103 us.

### Right-half recovery while holding Shift

In [Unicorn](../tools/emulate.py), the right half holds Shift for 200 ms, loses `CHALLENGE`/`ACK` replies for 250 ms or 1000 ms, and presses `P` 100 ms after link return. Because a new keypress breaks long offline backoff immediately, `Shift+P` arrives in 17,502 / 17,516 us with clean release order. All nine `Shift+F+J` variants also produced `Shift+Enter` and clean releases.

### Drops under one-way link loss

Unicorn three-ELF regressions inject 50, 135, 180, and 310 ms link drops right as `J` (HID 13) is pressed for 55 ms after `P`. With fixed +8 dBm and queued tap recovery, every case emits exactly one press and release. [src/integration_tests.derp](../src/integration_tests.derp) also covers three consecutive taps across a 285 ms blackout (left Space + two right `J`s) across all channels and timestamp wraparound, plus one-way reply loss. Setting the repeat-based channel-hop threshold to 6 repeats eliminated 26/1000 false hops seen at 5 repeats under 1 kHz `Shift+Q` contention while still hopping within 45 ms on one-way reply loss.

## Current and charge model

`derp run . --release -- energy --mah 100 --board-na 10000` prints per-half CSV estimates. The 100 mAh cell and 10 uA board overhead are illustrative defaults until bench-measured.

* **SoC currents (nRF52840 datasheet):** [sleep](https://docs.nordicsemi.com/r/bundle/ps_nrf52840/page/_tmp/nrf52840/autodita/current/parameters.i_sleep.html) 3.16 uA (System ON, RTC, RAM retention; System OFF 0.4 uA in dedicated test only), [CPU](https://docs.nordicsemi.com/r/bundle/ps_nrf52840/page/_tmp/nrf52840/autodita/current/parameters.i_cpu.html) 3.3 mA (Flash CoreMark, HFXO, DC/DC), [RADIO](https://docs.nordicsemi.com/r/bundle/ps_nrf52840/page/radio.html) 4.8 / 9.6 / 14.8 mA at 0 / +4 / +8 dBm TX and 5.2 mA at 2 Mbps RX, [RNG](https://docs.nordicsemi.com/r/bundle/ps_nrf52840/page/_tmp/nrf52840/autodita/current/parameters.i_rng.html) 635 uA (128 us start + 120 us/byte bias-corrected, batched into 12-byte refills).
* **Board/peripherals:** [battery divider](hardware.md#battery-voltage-sensing) 2.5 uA continuously; ADC samples add 1 mA for 500 us per active sample (507 samples/workday ~0.00007 mAh, zero in idle); row pull-downs add 50 uA during 48 us scans; HFXO adds 400 uA over 350 us startup when not already accounted for by CPU/RNG/radio.
* **Instruction profile:** `uv run tools/emulate.py --profile` measured ~27.7k Thumb instructions for `HELLO`, 45.4k for `CHALLENGE` + first `STATE`, and up to 12k for `STATE` (modeled at 1.5 cycles/instruction at 64 MHz). DerpL builds with `--release` (external C uses `-Oz`), which cut instruction counts by >2x vs `-Oz` on DerpL code (45.1k vs 103.5k instructions).

| Daily workload | Activity | Left (mAh) | Right (mAh) |
|---|---|---:|---:|
| Workday | 36,000 burst keystrokes over 8 h | 0.526 | 0.526 |
| Heavy typing | 7 keys/s for 6 h | 0.999 | 0.999 |
| Gaming | W held + alternating A/D for 3 h | 1.176 | 0.376 |
| Idle | 24 h untouched | 0.376 | 0.376 |
| Overnight | 8 h idle, normalized to 24 h | 0.376 | 0.376 |
| Poor link | Workday with 20% bidirectional loss | 0.580 | 0.581 |
| Dongle offline | Full workday typed with receiver unplugged | 0.810 | 0.812 |

In the workday scenario, each half processes 18,000 presses and 54,057 transmissions (11.30 s total radio time); idle produces zero transmissions. Moving from adaptive power to fixed +8 dBm increased modeled workday drain by ~6.3% (0.495 -> 0.526 mAh/day per half, ~190 days on an ideal 100 mAh cell at 10 uA board overhead). Real autonomy is dominated by actual board leakage: at 130 uA board leakage instead of 10 uA, the same model predicts ~29 days (30 days on 100 mAh allows 138.9 uA total average current before self-discharge and cutoff).

## Calibration without rebuilding

[profiles/default.toml](../profiles/default.toml) matches [src/energy.derp](../src/energy.derp). Override only changed fields in a custom TOML file (max 4096 bytes; integers only; `--board-na` overrides the file):

```sh
printf 'board_na = 25000\nscan_us = 65\n' > target/example.toml
bun run energy --mah 100 --profile target/example.toml
bun run benchmark --profile target/example.toml
bun run simulator --profile target/example.toml --seed 23 --record target/calibrated.trace
bun run replay target/calibrated.trace
```

`DP-TRACE3` trace headers embed the full TOML profile so replays remain self-contained.

## Physical measurement plan

Power one half through a current meter in place of the battery with USB disconnected, matching voltage, distance, and dongle position between ZMK and DerpPeripherals. Measure idle current after 10 s, 15 min, and overnight; held-key current; charge per tap and burst; and offline-dongle drain. Measure contact-to-USB latency (p50/p95/p99/max) with a single logic analyzer capturing both switch GPIO and USB traffic, excluding OS/compositor latency. Physical bench numbers are not yet recorded.

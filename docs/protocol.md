# Radio protocol v1

Each transmitter has an independent 32-byte root key provisioned locally at build time; there is no over-the-air pairing mode. The left image embeds key 0, the right image embeds key 1, and the dongle embeds both. Unit tests use fixed dummy keys and seeded PRNGs that are never used in firmware builds. Treat `.local/pairing.bin` and built ELF/BIN/HEX/UF2 files as secrets; physical Flash/bootloader access can extract keys because UICR readback protection is not enabled.

## Packet format

Every DPL packet is 32 bytes. Byte 0 encodes version and packet type, byte 1 is the node ID, and bytes 2-3 are zero. All wire integers are little-endian. [src/radio_frame.derp](../src/radio_frame.derp) uses HMAC-SHA256, [HKDF-SHA256](https://www.rfc-editor.org/rfc/rfc5869), and [ChaCha20-Poly1305](https://www.rfc-editor.org/rfc/rfc8439) from the DerpL standard library, cross-checked against OpenSSL test vectors.

| Type | Bytes 4-15 | Bytes 16-31 |
|---|---|---|
| `0x10 HELLO` | 96-bit client nonce | First 16 bytes of HMAC over bytes 0-15 + 12 zero bytes |
| `0x11 CHALLENGE` | 96-bit dongle nonce | First 16 bytes of HMAC over bytes 0-15 + client nonce |
| `0x12 STATE` | `u32` counter + 8-byte ciphertext | Full 16-byte AEAD tag |
| `0x13 ACK` | Matching `u32` counter + 8-byte ciphertext | Full 16-byte AEAD tag |
| `0x14 MOTION` | `u32` counter + 8-byte ciphertext | Full 16-byte AEAD tag (simulator mouse load only) |
| `0x15 NOTICE` | `STATE` counter + encrypted 8 zero bytes | Full 16-byte AEAD tag (no reply) |

In the [simulator mouse generator](../src/motion.derp), the first four payload bytes of `MOTION` carry accumulated `(X, Y)` modulo 65,536 (low 16 bits = X; max 511 counts/axis/frame), allowing exact recovery across up to 64 dropped frames via signed deltas. `MouseUsb` polls at 1 ms only when new motion exists. Mouse code is simulator-only and excluded from keyboard firmware images.

HKDF derives session keys from the root key with salt `client_nonce || dongle_nonce` and info `DerpPeripherals v1`. The dongle keeps the prior session alive until the first valid `STATE` under the new key, returning the cached `CHALLENGE` on duplicate `HELLO` and overlapping HKDF with `CHALLENGE` transmission. Freshness relies on hardware RNG on both sides; compromise of a root key does not provide forward secrecy, and the protocol has not undergone an independent security audit.

AEAD AAD is bytes 0-7; nonce is bytes 0-7 padded with four zero bytes. `STATE` and `ACK` use distinct type bytes, and each transmitter has a separate key. Word 0 of `STATE` carries switches and telemetry; word 1 carries the timestamp offset. Word 0 of `ACK` carries commands (`BOOT` or session reset); word 1 is zero. Retries resend the exact sealed ciphertext.

## Delivery policy

* Each half holds a 16-entry ring queue of matrix snapshots plus one in-flight packet. Press snapshots expire after 400 ms; overflow evicts the oldest entry. Stale head entries are pruned before TX. Dropped/skipped snapshots advance the counter so a delayed ACK cannot remove a newer packet.
* While keys are held, a refresh snapshot is sent 70 ms after ACK. After 175 ms without a fresh state, the dongle releases that half's keys and invalidates the session (duplicates do not extend the lease). On lost reply, the dongle remembers expired positions to filter stale queued presses on reconnect until released or refreshed. Standalone releases and hold refreshes have a 120 ms window. In idle, half radio sleeps completely.
* Channels are `2408`, `2442`, and `2476` MHz. Both halves and the dongle always transmit at fixed `+8 dBm` (matching `CONFIG_BT_CTLR_TX_PWR_PLUS_8=y`). After 8 missed ACKs, a half re-handshakes (allowing 4 extra retries on the confirmed channel for the first `STATE` after a fresh `CHALLENGE`). Channel hopping begins after 10 misses on re-handshake (12 if no `STATE` was ever sent yet).
* The dongle tracks per-side repeats and schedules a channel hop after 6 repeats of an already-accepted `STATE` or late `HELLO` without new state, or on hold expiry (unless a new handshake started within 8 ms).
* Each 8 ms window on the dongle is marked busy if background RSSI exceeds `-55 dBm` or >=2 hardware CRC/length errors occur; three consecutive busy windows trigger a frequency hop. A valid packet from the other half no longer clears the error count.
* On cold start, `HELLO` overlaps debounce (right transmits at 500 us, left at 2500 us so replies do not collide), with a paired copy at +400 us (left) or +480 us (right) reusing one HMAC/RNG/RX window. If the contact bounces away before confirmation, the half aborts and sleeps without sending `STATE`.
* Retry intervals are staggered per side (`2070/2200 us`, `2090/2370 us` for `HELLO`; `1930/1650`, `1830/1610`, `1490/1660 us` for `STATE`, with right shifting to `2220 us` after consecutive errors plus 0-15 us jitter) to avoid phase-locking with periodic interference.
* Minimum dongle reply delay is 120 us (`ACK`) and 760 us (`CHALLENGE`), rising to 760 us for `ACK` during active 1 kHz simulator mouse traffic (reverting after 40 ms quiet). Replies take priority over TinyUSB polling.
* After 16 consecutive misses, a half enters offline mode: during a confirmed hold it probes channels up to 245 ms from the last ACK; otherwise probe spacing steps 8.5 -> 18 -> 96 ms (and 96 -> 192 -> 384 ms during offline holds), with any new keypress immediately breaking long backoff for up to 6 probes across all three channels.
* Because `STATE` and `HELLO` require authenticated software-verified replies, standard hardware auto-ACK ESB receivers are not supported.

## Cross-half input ordering

When a session is already active, a new contact after idle may send a single fire-and-forget `NOTICE` 500 us before debounce finishes (provided the switch is still closed). It shares the `STATE` counter space and gives the dongle up to 16 ms to hold off ordering decisions from the other half without generating a keypress or extending holds.

In [`STATE` payloads](../src/snapshot.derp), bits `20..0` of word 0 hold the 21-switch mask. Telemetry ([src/telemetry.derp](../src/telemetry.derp)) uses bits `31..30` for TX power (`1, 2, 3` = `0, +4, +8 dBm`), bit `29` for VBUS presence, and bits `28..21` for voltage (`1..220` = `2400 + 10 * code` mV), ADC error (`221`), or low 4 `RESETREAS` bits (`240..255`). Word 1 stores `(debounce_complete_us - last_rx_reply_end_us) mod 2^32`. The dongle adds this delta to its own reply-end timestamp (falling back to receive time if future or >=408 ms old). AEAD verification, replay rejection, and hold leases never depend on sender timestamps.

After 8 seconds of idle or an [RTC overflow](https://docs.nordicsemi.com/r/bundle/ps_nrf52840/page/rtc.html) (latched without an IRQ), the next keypress refreshes the time anchor with zero periodic sync packets.

* For a first base-layer key, [src/hub.derp](../src/hub.derp) checks `NOTICE`, an in-progress handshake on the other half, and mouse packet gaps so physically earlier Ctrl/Shift/Super/layer keys win even if the letter arrives first. When only one hand is active in a warm session, keys emit immediately.
* Releases can be held up to 16 ms (12 ms for combo candidates or modifier releases under active mouse load) to distinguish overlapping chords from sequential taps when packets are delayed.
* Combos compare scanner timestamps strictly under 50 ms, with up to 20 ms delivery slack if the other half signaled `NOTICE`/`HELLO` or under mouse contention. Equal-timestamp ties order releases before presses, so a 2 ms gap between `D` release and `K` press emits `D` then `K` even if packets arrive out of order.
* Each half keeps at most one deferred snapshot; cross-half changes drain in estimated timestamp order, and duplicate packets return cached replies without extending hold leases.

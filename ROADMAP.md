# SB ESP32 Studio roadmap

Work through one numbered milestone at a time. Record the test result and any device evidence below before marking a milestone verified. Keep firmware dependencies visible even when the desktop work passes.

| Step | Feature | State | Acceptance check |
| --- | --- | --- | --- |
| 01 | OTA progress | Desktop and blink test firmware implemented, hardware verification pending | Follow one update through reboot, confirm version and test failure handling |
| 02 | Wi-Fi discovery | Desktop implemented, board pending | Discover ESP32 services via mDNS, deduplicate results and retain manual entry |
| 03 | Firmware rollback | Integration helper and desktop reporting implemented, board pending | Recover the previous working image after a failed boot self-test on a test board |
| 04 | Device dashboard | Desktop and blink test firmware implemented, hardware verification pending | Show chip, MAC, IP, flash size and running version with explicit unknowns |
| 05 | Firmware library | Implemented, hardware verification pending | Import, identify by hash and reselect a version for the right chip |
| 06 | Command learning mode | Implemented, hardware verification pending | Explain each executed command, its flags and output alongside the existing write preview |
| 07 | Batch flashing | Planned | Flash two boards independently and isolate cancellation and errors by port |
| 08 | GitHub Releases | Planned | Select a compatible asset and verify its digest before use |
| 09 | Studio updates | Planned | Verify a signed desktop release and recover from interrupted installs |

## 01 · OTA progress

Proposed ESP-IDF contract for boards that support monitoring. Existing POST-only boards keep the acceptance message.

- [x] Preview the POST and accept an optional X-OTA-ID response header (1–100 letters, digits, underscores or hyphens).
- [x] Poll the same board using GET /ota/status?id=job-3 and the same authentication. Ignore mismatched jobs. Stop monitoring on close, user request, terminal state or ten minutes. Stopping monitoring leaves the board running.
- [x] Implement the endpoint in the copied blink firmware, persist the job ID and report progress. In this example `confirmed` means the target app booted and initialized its GPIO; it is not a comprehensive device self-test. The HTTP endpoint is unauthenticated and disabled by default, for isolated testing only.
- [ ] Test on hardware. Record the board model, previous and new versions, reboot recovery and failed download result here.

## 02 · Wi-Fi discovery

- [x] Scan for `_sb-esp32._tcp.local`, deduplicate endpoints and allow manual entry.
- [ ] Configure board firmware to advertise its API port and TXT `scheme=https` or `scheme=http`.
- [ ] Verify discovery, selection, HTTPS trust and no-device behavior on a physical local network.

## 03 · Firmware rollback

- [x] Provide an ESP-IDF helper for confirming or rejecting a pending image after a board-specific self-test.
- [x] Recognize a board-reported `rolled_back` terminal state for the matching OTA job.
- [ ] Integrate the helper, self-test and persistent job reporting into both board firmware versions.
- [ ] Configure rollback for the installed ESP-IDF version and verify success, failed self-test, power loss and missing fallback on hardware.

## 04 · Device dashboard

- [x] Show USB identification and network device details separately, with unknown fields and timestamps.
- [x] Provide the `/device` endpoint in the blink test firmware and validate bounded responses in Studio.
- [ ] Verify both views against a physical board and confirm values after an update and reconnect.

## 05 · Firmware library

- [x] Import local copies, identify by SHA-256, detect recognized application chip/version, and prevent known target mismatches.
- [x] Verify the saved copy when selecting it and verify the staged bytes before USB preflight. Require the build-defined offset for addressed images.
- [x] Remove entries with a warning about saved profiles and repair damaged copies by reimporting the original.
- [ ] Verify the full selection and flash workflow on a physical board.

## 06 · Command learning mode

- [x] Explain actual esptool command arguments and show recent original output with explanations for each command in the current operation.
- [x] Show the same argument explanations in the reviewed write preview and distinguish complete, failed and cancelled commands.
- [x] Keep unknown messages explicit, preserve the complete session log, and avoid treating hash verification as proof that firmware boots.
- [ ] Verify the UI and messages with a physical device and a newly packaged release.

## Verification log

- 2026-12-15 · Baseline — OTA request preview and USB command preview. 61 automated tests passed. Physical device checks pending.
- 2026-12-15 · Step 01 — 62 tests passed, including mocked job correlation and invalid progress checks. Syntax checks passed. Board API and hardware verification pending.
- 2026-12-15 · Step 02 — 63 full-suite tests and 14 focused tests passed, including discovery and endpoint selection. Physical network and board advertisement verification pending.
- 2026-12-15 · Step 03 — 64 JavaScript tests and syntax checks passed. ESP-IDF toolchain and board unavailable, so firmware compilation and hardware rollback remain unverified.
- 2026-12-15 · Step 01 follow-up — 17 focused tests passed, including recovery after a prolonged disconnect. Board-side implementation and hardware verification remain pending.
- 2026-12-15 · Step 01 board implementation — ESP-IDF 6.0 build passed with OTA enabled and placeholder Wi-Fi configuration, and 65 JavaScript tests passed. Firmware fits the default 1 MiB OTA slot with 6% free. The connected ESP32 has been identified, but Wi-Fi setup, initial flash and hardware OTA verification remain pending.
- 2026-12-15 · Step 04 — 67 JavaScript tests passed and the ESP-IDF 6.0 blink firmware built with the test server enabled. Physical dashboard and network verification pending.
- 2026-12-15 · Step 05 — 71 JavaScript tests and syntax checks passed, including duplicate import, damage recovery, staged integrity and target selection. Physical flashing and a new packaged release have not been verified.
- 2026-12-15 · Step 06 — 75 JavaScript tests and syntax checks passed, including a mocked review and flash, command arguments, output, errors and cancellation. Physical and packaged-app verification pending.

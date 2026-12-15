# SB ESP32 Flashing Studio
[Feature roadmap and verification log](ROADMAP.md)

Electron desktop programmer for USB-connected ESP32 boards. Release builds include Espressif esptool 5.3.0. Operators can use the packaged app without installing Python or Node.js.

## Firmware library

Choose a firmware mode, then open **Firmware library** and import a BIN or HEX. Studio stores a private local copy and displays its SHA-256. Recognized standalone ESP-IDF application BINs show their chip and version; other images show an unknown target. Duplicate content in the same mode uses the existing entry. Reimport the original file to repair a missing or damaged library copy.

Choose an entry and select **Use image**. Addressed BINs require the exact offset from the build. A known chip that conflicts with the current chip selection or identified USB board is rejected. All images still go through normal device and flash-plan preflight. Library files live in Studio's application data directory and are not synchronized through project profiles. Removing an entry can break saved profiles that refer to it.

## Learn about commands

Open **Learn about the commands** above the session log. During identification, preflight, flashing or export, each esptool command shows its arguments, their purpose, its outcome and recent output with explanations. Expand a command and **Output explanations** to inspect the original message alongside its meaning. Unrecognized messages are identified as such. The panel keeps the current operation and up to 30 recent messages per command; the session log retains the full recorded output and can be saved. Command text is for inspection, not shell execution.

The reviewed flash plan also explains its proposed write command. Actual commands appear as they run, including the checks performed before a write. A reported hash verification concerns written data and does not establish that firmware is authentic or boots successfully. See the [esptool command documentation](https://docs.espressif.com/projects/esptool/en/latest/esp32/esptool/basic-commands.html) for details.

## Device dashboard

Use **Identify** to read the selected USB board's chip, MAC and physical flash size. USB does not provide the running application's network address or version, so those fields remain unknown. In **OTA update**, enter a board endpoint and choose **Read device details** to query the network board separately. Readings are snapshots and are cleared when the corresponding selection changes.

Compatible firmware exposes `GET /device` alongside `POST /ota` and returns JSON with `chip`, `mac`, `ip`, `version` and numeric `flashSize` in bytes. Unsupported or missing values appear as unknown. Studio does not assume the USB and network boards are the same. The blink test firmware provides this endpoint when its test server is enabled; its HTTP server has no authentication and is intended only for an isolated network.

## OTA and command preview (source build)

For device discovery, advertise the mDNS service `_sb-esp32._tcp.local` with the board's hostname, API port and TXT record `scheme=https` (or `scheme=http`). Select **Find devices** in the OTA dialog and choose the board. Studio uses `/ota` as the endpoint. Service announcements are untrusted, so verify the endpoint and use a trusted HTTPS certificate before sending credentials. Discovery depends on multicast and local network permissions. Manual entry remains available.

Run the updated source with `npm start`. Open **OTA update** and enter the board endpoint (for example `https://esp32.local/ota`) and an HTTPS URL pointing directly to the standalone ESP-IDF application BIN. **Inspect local app BIN** optionally checks a local copy and displays its metadata and SHA-256. This does not compare it with the hosted file. The inspector supports plain app images without appended signature blocks.

Select **Preview POST** to review the request. Editing any field requires another preview. **Send update request** makes one request like this:

```http
POST /ota HTTP/1.1
Host: esp32.local
Content-Type: application/json

{"url":"https://example.org/app.bin"}
```

An optional Bearer token is sent only to an HTTPS board endpoint. Studio does not follow redirects. Plain HTTP exposes the URL on the network, so use HTTPS for private download links. The board must already implement this endpoint, validate the URL and firmware, and download the image itself. Use a certificate trusted by the client. See [ESP-IDF OTA requirements](https://docs.espressif.com/projects/esp-idf/en/latest/esp32/api-reference/system/ota.html) for the OTA data partition and two application slots. A 2xx response confirms the request only. Check the running version after reboot before retrying.

For USB flashing, choose **Review flash plan → Inspect esptool command** to see the write arguments before approval. The session log also shows the commands as they run. Temporary file paths expire with the plan.

## Install or run the release

| Platform | Package | Start the app |
| --- | --- | --- |
| Intel Mac, macOS 13 Ventura or newer | `sb-esp32-studio-1.2.0-mac-intel.zip` | Extract the ZIP with Archive Utility, move **SB ESP32 Flashing Studio.app** to Applications, then open it. |
| 64-bit Windows 10 or 11 | `sb-esp32-studio-1.2.0-windows-x64.zip` | Extract the complete folder and run **SB ESP32 Flashing Studio.exe**. |
| 64-bit Ubuntu 24.04 | `sb-esp32-studio_1.2.0_amd64.deb` | Run `sudo apt install ./sb-esp32-studio_1.2.0_amd64.deb`, then launch **SB ESP32 Flashing Studio** from Applications. |

The macOS app is unsigned and unnotarized. After attempting to open your trusted copy, use **System Settings → Privacy & Security → Open Anyway** if Gatekeeper blocks it and the option is available. Windows SmartScreen can display a prompt for the unsigned portable executable. Desktop GUI runtime testing and physical USB flashing are still pending for these changes.

Use the **APP 1.2.0** version shown in the footer to distinguish the rebuilt release. Quit older copies before opening the new app. The standalone macOS app in `dist/` is refreshed during packaging as well.

## Program a board

1. Connect your ESP32 with a USB data cable and close external serial monitors. Choose its detected port. Typical examples are `/dev/cu.usbserial-…`, `COM5`, and `/dev/ttyUSB0`. The integrated monitor releases the port automatically for device operations.
2. Choose the actual chip or use **Auto-detect**. Use **Identify** to read the detected flash and chip information at 115200 baud. Start flashing at 115200 as well.
3. Click **Browse…** or drop a BIN or HEX file onto the firmware box; the mode changes automatically. No connected board is needed to choose firmware. If a chooser does not open, expand **Other ways to select firmware** and use **Open system dialog…**, or paste the full file path and choose **Load path**. Choose **Addressed BINs** for separate images. Expand **Advanced flash settings** to review the flash mode, frequency, size, and partition-table offset. **Keep image setting** is the default. Importing an ESP-IDF manifest populates these visible settings.

| Mode | Select | Address |
| --- | --- | --- |
| **Merged BIN** | A complete raw image built for base `0x0` | `0x0` |
| **Intel HEX** | An Espressif-compatible HEX file | Embedded addresses |
| **Addressed BINs** | Separate bootloader, partition table, application and other required files, or a compatible app-only update | The exact offsets from your build |

4. Press **Flash** to validate and write directly, without a review dialog. The readiness summary shows the selected destination, firmware and target/speed, and explains any missing selections. This reads the connected chip, revision, MAC, flash capacity, and current partition table. It validates executable image headers, segment checksums, appended SHA-256 digests when present, target/revision compatibility, erase-sector overlaps, partition boundaries, and capacity. Writing starts automatically after validation succeeds. Device identity and the partition table are rechecked before writing immutable temporary copies; changing the original file cannot change an in-progress flash. Affected firmware and stored data may be overwritten.
5. For an optional review before writing, choose **Review flash plan** instead. This validates without writing. Review the plan's files and SHA-256 hashes, write/erase ranges, flash settings, partition layout, and affected data. Acknowledge the review, then press **Write reviewed firmware**. The app rechecks the device and its partition table and writes the reviewed temporary copies. Plans expire after 15 minutes and each confirmation can be used once.
6. Watch overall and per-region write progress, byte totals, estimated payload speed, elapsed time, and estimated remaining write time. Verification and resetting remain separate phases. Check the result and confirm the firmware boots in the serial monitor. **Save full log** retains the esptool output and source firmware hashes.
7. Use **Demo** to try the animation without connecting a board.

A raw merged BIN can overwrite stored settings in gaps between regions. An app-only update requires a compatible bootloader and partition table already on the board. For secured devices and eFuse programming, use your established provisioning workflow.

Preflight uses the partition-table offset from **Advanced flash settings**, initially `0x8000`; change it for builds with a custom offset. Merged images require a valid chip-specific bootloader, partition table and application. Addressed BINs can update a bootloader, application, partition table or data within the known layout. Intel HEX retains its embedded sparse addresses. Unrecognized layouts, encrypted images, and devices that cannot disclose the required identity/capacity information are rejected instead of bypassing esptool's protections. Preflight checks image integrity and compatibility; it does not authenticate firmware signatures or guarantee application behavior. Preparing or identifying a device may leave it in download mode; if you cancel a plan, reset the board to run its existing application.

## Project profiles

Use **Save as…** to name the current project. A profile stores firmware locations, addressed offsets, chip, baud, manual-boot selection, flash settings and partition-table offset. Saving the same name updates that profile. Select a saved profile and press **Load**; files and hardware are validated again at preflight. An unavailable saved port must be selected again.

**Export profile…** writes a JSON profile with paths relative to the profile file. Move the profile and its firmware together, preserving their relative locations, then use **Import profile…** on the destination computer. Profiles reference firmware rather than embedding it. Saved profiles are stored in Electron's application user-data directory.

## Serial monitor

Select the device port above, set the monitor's baud, data bits, parity, stop bits, flow control and DTR/RTS states, then press **Connect monitor**. Receive data can be viewed as text or HEX, with optional timestamps and paused scrolling. Send text with LF/CR/CRLF/no ending, or HEX byte pairs such as `01 A0 FF`. Use the up/down arrows in the message field to recall the last 100 messages. Changing DTR/RTS can affect reset or boot behavior on boards wired to those signals.

The monitor closes before Identify, preflight or flashing, and attempts to reconnect afterward, including when an operation fails or is cancelled. Where USB identity metadata is available it follows that identity after port renumbering. Otherwise it retries the original path. A reconnect failure is reported separately and does not change the programming result. Disconnecting the monitor during an operation prevents its automatic reopening. An unexpected unplug requires reconnecting the device and using **Connect monitor** again.

## Session logs and recovery guidance

Logs support message search, exact level/source filters, timestamps, paused scrolling and copying visible records. The screen retains the latest 2,000 records; the serial view retains approximately 256 KiB. **Clear view** only clears the display. The complete backend journal, including serial text and raw HEX bytes, is written to `logs/` in the application's user-data directory, and **Save full log…** exports the complete journal as text or JSONL regardless of display filters. A journal write failure is displayed. Logs may include device output and configuration values; manage the saved files accordingly.

Failed operations show recovery guidance for port access, bootloader connection, disconnects, image integrity, incompatible firmware and partition/capacity problems, alongside the original engine output. After an interrupted write, return the board to download mode and flash again or review a new plan. A successful flash means the engine completed; inspect verification results and check application startup separately.

## Generate BIN and HEX files

Open the ESP-IDF terminal in the firmware project. Replace `esp32` with your board's target. Skip `set-target` if your target is already configured.

```sh
idf.py set-target esp32
idf.py build
idf.py merge-bin -o release.bin -f raw
idf.py merge-bin -o release.hex -f hex
```

The default-base raw image is `build/release.bin`. The Intel HEX output is `build/release.hex`. To load separate images, click **Import ESP-IDF manifest** and choose `build/flasher_args.json`. Keep the JSON and the binaries in their original relative locations. **Merge / export** combines the loaded images into a BIN or HEX, including for older ESP-IDF builds without the `merge-bin` command.

In Arduino IDE, select the exact board and partition scheme, then use **Sketch → Export Compiled Binary**. Use the exported `.merged.bin` in **Merged BIN** mode if your board core built it for `0x0`. If the export contains separate images, use the file paths and addresses in the verbose upload command. The in-app **Firmware guide** covers these steps.

## USB troubleshooting

- Check the cable and the USB-UART driver for your adapter if no port appears.
- On Ubuntu, inspect the serial device's group. If it belongs to `dialout`, run `sudo usermod -aG dialout "$USER"` and sign out and back in.
- If the board cannot enter download mode automatically, hold BOOT, tap EN/RESET, then release BOOT on a typical BOOT/EN board. Select **Manual boot** and choose the newly listed port if it changes.
- If a write stops midway, confirm the intended image and flash map, return the board to download mode, and reflash.

## Build from source

Use Node.js 22.12+ and npm, `curl`, and `tar`. Use the x64 Node build to run the source app on any of the three x64 target systems. GitHub release access is required on the first build. On Linux/macOS, install `zip` and `unzip`. Windows 10/11 provide `curl.exe` and `tar.exe`.

```sh
npm ci
npm run prepare:engine
npm start
```

Build for the current platform with `npm run package`. On macOS or Linux, run `npm run package -- all` to rebuild all supported platforms in `dist/`: macOS and Windows ZIPs, plus Linux TAR.GZ and Debian packages. Individual target arguments are `darwin`, `win32`, and `linux`. The Debian archive is assembled without a system dpkg dependency. Make the macOS ZIP on Linux or macOS so its framework symlinks are preserved. Packages include the unmodified upstream esptool executable, license and source archive. SerialPort is a production dependency; its Node-API prebuilds are unpacked outside ASAR for native loading.

## Validation

```sh
npm run check
npm test
npm run test:ui
npm run test:electron
```

`npm test` covers firmware and partition validation, malformed manifests/HEX, process errors/timeouts/cancellation, direct flashing and reviewed-plan integrity, device changes, cancellation before writing, profiles, complete journal exports, mock serial traffic and handoff, and DOM interface workflows (including drag-and-drop, readiness, direct flash and optional review) using the actual renderer and service modules. It also checks supported native serial prebuilds. If the host's bundled esptool has been prepared, a real `image-info` invocation checks a generated image's checksum and digest; otherwise that check is explicitly skipped.

`npm run test:ui` runs just the DOM workflow tests. `npm run test:electron` launches the production Electron main/preload/renderer with simulated USB/engine IO and deterministic file dialogs. It requires a desktop session that permits Electron processes to launch. These tests do not program physical hardware. Physical flashing, USB re-enumeration and release runtime testing are still required on each supported OS.

After packaging, run `npm run verify:package -- "dist/SB ESP32 Flashing Studio-darwin-x64/SB ESP32 Flashing Studio.app"` (or pass the Windows/Linux unpacked application folder). This verifies that packaged source matches the current source, runtime serial dependencies and native prebuilds are present and unpacked, the engine exists, and test artifacts are excluded.

To rebuild with downloaded Electron archives, set `SB_ELECTRON_ZIP_DIR` to the folder containing `electron-v44.10.1-{darwin,win32,linux}-x64.zip`. With all three archives in `.build-cache`, run `SB_ELECTRON_ZIP_DIR=.build-cache npm run package -- all` on macOS or Linux. Verify the Electron archives against the release's `SHASUMS256.txt` before use. The esptool archives and source archive are cached in `.build-cache` and checksum-checked automatically. The Linux target also produces an unpacked application folder. Every target is verified against the current source before its archives are created.

- [Espressif esptool v5.3.0](https://github.com/espressif/esptool/releases/tag/v5.3.0)
- [ESP-IDF build and merge commands](https://docs.espressif.com/projects/esp-idf/en/latest/esp32/api-guides/tools/idf-py.html)
- [esptool flash commands](https://docs.espressif.com/projects/esptool/en/latest/esp32/esptool/basic-commands.html)

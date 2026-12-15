# Blink OTA test

This example is for an isolated, trusted test network. Its board API uses HTTP without authentication. Anyone who can reach it can request an update. HTTPS protects the board's firmware download with the ESP-IDF certificate bundle, but the example does not authenticate the update requester or require signed firmware. Do not expose this endpoint to an untrusted network. The endpoint is disabled by default.

The initial USB flash changes the partition table and OTA metadata. Back up any board data first. This example's first successful boot checks GPIO initialization; it is not a complete device health test or production rollback implementation.

With ESP-IDF 6.0 installed, run from this project directory:

```sh
. /Users/admin/.espressif/v6.0/esp-idf/export.sh
idf.py -B build-ota menuconfig
```

Under **Blink OTA example**, enable the unauthenticated test endpoint and enter your Wi-Fi SSID and password. Save and exit. These settings are stored in the ignored `sdkconfig` and embedded in the firmware image. Do not share the configured image or commit credentials.

Build and flash the bootloader, partition table and initial app, then monitor the board:

```sh
idf.py -B build-ota build
idf.py -B build-ota -p /dev/cu.usbserial-1420 flash monitor
```

The serial log prints the board's `http://<address>/ota` endpoint once Wi-Fi connects. Use that endpoint in Studio and leave the Bearer token blank. Host a subsequent standalone application BIN at a direct HTTPS URL reachable by the ESP32. The HTTPS certificate must be trusted by the ESP-IDF certificate bundle, and the board needs time synchronization and network access. Build the updated image with the same partition layout and configured Wi-Fi. The update image's running application must also implement the status endpoint to report the result after reboot.

The same test server exposes `GET /device` for the Studio network dashboard. Select **Read device details** in the OTA dialog after entering the endpoint. The displayed version is the ESP-IDF app version embedded in the running image.

Select **Preview POST**, then **Send update request**. Studio polls the job ID until the board reports `confirmed` or `failed`, or monitoring times out. A timeout is not proof of failure. `confirmed` here means the new image reached startup and GPIO initialization. Check the serial monitor and running version as well. The board keeps the latest job ID in NVS. Power interruption or replacement with firmware that lacks this protocol can prevent a result from being reported.

To exit the IDF monitor use Ctrl-]. Changing the endpoint, partition table, bootloader settings or NVS format in a future image requires a compatibility review.

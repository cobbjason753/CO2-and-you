# CobSci · CO2 & You

CobSci is the company; CO2 & You is the sensor. Customers manage their sensors in the CobSci portal at https://app.cobsci.com.

| Path | What |
|---|---|
| `Dsp_v1_Cloud/` | ESP32-S3 sensor firmware (SCD4x CO2/temperature/humidity, 2.13″ e-ink or the older OLED screen, Wi-Fi setup by QR code, updates with rollback) |
| `web/` | Platform: device API, customer portal, admin & back office — see [web/README.md](web/README.md) |
| `docs/mobile-apps.md` | CobSci phone app: the installable app, and App Store / Google Play options and requirements |
| `.github/workflows/release.yml` | Tag `v<N>` → builds the firmware and attaches the update file and the factory image to a GitHub Release |
| `.github/workflows/firmware-ci.yml` | Compiles the firmware (and checks the factory image) on every push that touches it |
| `.github/workflows/web-ci.yml` | Type-check, tests and build for `web/` |
| `.github/workflows/platform-cron.yml` | Fallback trigger for housekeeping (alerts, emails, reports) every 3 hours; normally it runs with the devices' :00 / :30 uploads |

## How the sensor firmware works

- On first boot each unit makes its own secret and enrolls it with the platform (or the factory
  flasher pins it at the bench). No shared credentials are built into the firmware, and the build
  needs no secrets.
- Every 5 minutes it measures. It uploads the buffered readings to `https://app.cobsci.com/api/device/readings`
  at **:00 and :30 clock time (UTC via NTP)**, each unit 0–59 s into the window, retrying for up to
  4 minutes; plus once about 90 s after start-up. Uploads are HMAC-signed with that secret and
  happen even when there is nothing new to send. Aligning every unit on the same windows lets the
  Neon database sleep in between (it bills per minute awake, ~5 min per wake-up); housekeeping
  (`/api/cron` work) runs with the first upload of each window
  (firmware v13+; earlier builds upload every 5 minutes)
  (protocol: [web/docs/device-api.md](web/docs/device-api.md)).
- Its **name comes from the portal**: the setup page only asks for Wi-Fi, and the room name
  customers type in the portal is shown on the screen.
- The platform tells each unit which build to run (pilot group first, then everyone). The unit checks
  the SHA-256, installs it in trial mode, and rolls back by itself if it can't reach the server
  within 20 minutes.
- One build drives every screen. At start-up the unit uses the screen model staff assigned to it in
  Admin, or else detects it (an OLED answers on I2C 0x3C; otherwise it is the 2.13″ e-ink), prints
  `SCREEN: <model> (...)` and reports the model in every upload. New units are e-ink; the OLED units
  are being retired (Admin › Fleet health lists those still in service). To add a screen, see
  `Dsp_v1_Cloud/display.h` and `web/src/lib/screens.ts`.
- At every start-up it takes a real CO2 measurement before joining Wi-Fi and prints the result
  (`SENSORTEST: ok co2=…` or `SENSORTEST: fail …`), which the factory flasher uses as its test.

Building locally (Arduino IDE): ESP32 core 3.3.12, board ESP32-S3, Flash Size 16MB, Partition Scheme
"16M Flash (3MB APP/9.9MB FATFS)", USB CDC On Boot Enabled, and the libraries WiFiManager,
Adafruit SSD1306, Adafruit GFX, GxEPD2, SparkFun SCD4x and ArduinoJson. A local build reports itself as
version 1; the platform then updates it to the current release.

## Releasing firmware

1. Merge the changes to `main` (the firmware build check must pass).
2. Publish a GitHub release with a **lowercase** tag `v<N>`, higher than any before (e.g. `v13`).
   The workflow attaches `firmware-v<N>.bin` (the update) and `firmware-v<N>-factory.bin`
   (bootloader, 16 MB partition table and firmware, for new boards).
3. In **Admin › Firmware**, add version `<N>` by linking
   `https://github.com/cobbjason753/CO2-and-you/releases/download/v<N>/firmware-v<N>.bin`,
   put a few units in the pilot group and click **Start pilot**.
4. When the pilot units report normally, click **Release to everyone**. Each unit picks it up on
   its next upload, within about 30 minutes.

The workflow also publishes `version.txt` to GitHub Pages. Only very old units (from before the
platform) look there; current units ignore it.

## Setting up a new board

Use **Admin › Provisioning › Flash & register** in Chrome or Edge with the board on USB. It wipes the
board, writes the factory image, checks that the CO2 sensor gives a real measurement and the screen is
found, registers the board with its key and prints its label — about a minute per board. Re-flashing a
board that's already registered keeps it in its house.

## History

Until November 2026 the sensors wrote directly to InfluxDB Cloud with a shared token built into the
firmware, each unit's House ID and Location ID were typed into its setup page, and a separate
repository (`CO2-and-you-reports`) emailed a daily report from InfluxDB.

In November 2026 everything moved to the CobSci platform: per-device secrets, names set in the portal,
platform-managed updates, and the daily report rebuilt in the platform in the same format. All units
were moved over (firmware v5 and later), the InfluxDB tokens were revoked, the old reports workflow
was disabled, and the InfluxDB history was not migrated — the platform's data starts on
18 November 2026.

The firmware still stores its upload position in a settings area named `influx`; that's only a
name, kept so units don't re-send their buffer after an update.

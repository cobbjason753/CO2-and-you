// ---- Which screen this build drives ----
// Pick ONE by changing DISPLAY_TYPE below (or pass -DDISPLAY_TYPE=2 from the command line).
// Everything else in the firmware (sensor, WiFi, setup QR, uploads, OTA) is the same for both.
#pragma once

#define DISPLAY_OLED    1   // 0.96" SSD1306 128x64, I2C 0x3C (shipping hardware)
#define DISPLAY_EPAPER  2   // 2.13" e-ink HAT 250x122, SPI (LAFVIN / Waveshare-compatible) -- experimental

#ifndef DISPLAY_TYPE
#define DISPLAY_TYPE DISPLAY_OLED
#endif

// ---- OTA safety for experimental builds ----
// The server offers the fleet release to any unit running an older FW_VERSION, and a local IDE
// build is always v1. On a test unit that would replace this experimental firmware with the
// production build at the next upload. So OTA installs are OFF by default for the e-paper build.
// Set to 1 only if you deliberately want a test unit to follow fleet releases again.
#ifndef ALLOW_OTA
  #if DISPLAY_TYPE == DISPLAY_OLED
    #define ALLOW_OTA 1
  #else
    #define ALLOW_OTA 0
  #endif
#endif

// ---- E-paper wiring (ESP32-S3) ----
// Use the HAT's 8-pin side connector, not the 40-pin Raspberry Pi header.
// Chosen to avoid pins already in use: I2C SDA/SCL 8/9, BOOT button 0, RGB LED 48, USB 19/20,
// strapping pins 3/45/46, and 33-37 (octal PSRAM on the N16R8 module).
#define EPD_PIN_SCK   12   // HAT "CLK"
#define EPD_PIN_MOSI  11   // HAT "DIN"
#define EPD_PIN_CS    10   // HAT "CS"
#define EPD_PIN_DC    13   // HAT "DC"
#define EPD_PIN_RST   14   // HAT "RST"
#define EPD_PIN_BUSY  21   // HAT "BUSY"
// HAT "VCC" -> 3V3, "GND" -> GND

// ---- E-paper panel driver ----
// 2.13" 250x122 panels have been made with several controllers. If the screen stays blank,
// shows noise, or only part of it updates, try the next one (check the label on the back):
//   GxEPD2_213_GDEY0213B74 SSD1680  - Waveshare V4; ribbon cable marked "FPC-A002"  (default:
//                                     matches the LAFVIN HAT; partial refresh fails with _BN)
//   GxEPD2_213_BN          SSD1680  - Waveshare V3
//   GxEPD2_213_B74         SSD1680  - GDEM0213B74
//   GxEPD2_213_B73         SSD1675B - Waveshare V2
//   GxEPD2_213_B72         SSD1675A - older V2
#ifndef EPD_PANEL
#define EPD_PANEL GxEPD2_213_GDEY0213B74
#endif

// Partial refreshes are fast (~0.3 s) but leave faint ghosting; do a full refresh this often.
#define EPD_FULL_REFRESH_EVERY 15
// ...and at least this often (ms) when the screen changes, so a slowly changing dashboard
// still gets cleaned. A change of screen type (setup -> dashboard etc.) always refreshes fully.
#define EPD_FULL_REFRESH_MS (60UL * 60UL * 1000UL)

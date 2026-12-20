// ---- Screen hardware settings ----
// One firmware drives every screen; which one a unit has is decided at start-up (display.cpp).
#pragma once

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

// ---- 2.13" (250x122) panel controller ----
// 2.13" 250x122 panels have been made with several controllers. If the screen stays blank,
// shows noise, or only part of it updates, try the next one (check the label on the back):
//   GxEPD2_213_GDEY0213B74 SSD1680  - Waveshare V4; ribbon cable marked "FPC-A002"  (default:
//                                     matches the LAFVIN HAT; partial refresh fails with _BN)
//   GxEPD2_213_BN          SSD1680  - Waveshare V3
//   GxEPD2_213_B74         SSD1680  - GDEM0213B74
//   GxEPD2_213_B73         SSD1675B - Waveshare V2
//   GxEPD2_213_B72         SSD1675A - older V2
// Other e-ink sizes: add a ScreenModel (display.h), its code (display.cpp) and its panel class
// (makeFor in display_epaper.cpp).
#ifndef EPD_PANEL_213
#define EPD_PANEL_213 GxEPD2_213_GDEY0213B74
#endif

// Partial refreshes are fast (~0.3 s) but leave faint ghosting; do a full refresh this often...
#define EPD_FULL_REFRESH_EVERY 15
// ...and at least this often (ms) when the screen changes, so a slowly changing dashboard
// still gets cleaned. A change of screen type (setup -> dashboard etc.) always refreshes fully.
#define EPD_FULL_REFRESH_MS (60UL * 60UL * 1000UL)

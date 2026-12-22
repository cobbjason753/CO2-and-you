// Screen interface used by the main sketch. The sketch says WHAT to show; display_oled.cpp or
// display_epaper.cpp decides HOW to draw it on that panel. One firmware drives every screen:
// display.cpp works out at start-up which one this unit has (see displayBegin below).
#pragma once
#include "display_config.h"

// Every screen this firmware can drive. The code ("oled-128x64") is what the device reports to
// the server and what staff can assign to a device in Admin. Add new hardware at the end.
enum ScreenModel {
  SCREEN_OLED_128x64 = 0,   // 0.96" SSD1306, I2C 0x3C (first hardware, being retired)
  SCREEN_EPD_250x122,       // 2.13" e-ink, SPI
  SCREEN_MODEL_COUNT
};

// What the "link" status screen should say (OLED shows it as a 4th rotating screen,
// e-paper as a footer line).
enum LinkState {
  LINK_OK,               // claimed and named: nothing to tell the owner
  LINK_NOT_REGISTERED,   // enroll got 404: contact support
  LINK_CONNECTING,       // no server reply yet
  LINK_NOT_LINKED,       // not claimed to a house
  LINK_NOT_NAMED         // claimed, no room name yet
};

struct DashState {
  bool sensorOK;
  bool hasReading;       // at least one reading taken
  float co2;             // ppm
  float tempF;
  float hum;             // %
  const char* name;      // room name from the portal, "" = not named
  LinkState link;
  const char* deviceId;
  const char* claimCode; // 8 characters from the server while the unit isn't in a house, "" = none
  int mode;              // OLED rotation: 0 CO2, 1 temp, 2 humidity, 3 link status
};

// Call after Wire.begin(). Uses the screen model the server assigned to this unit (saved in flash),
// or, when none is assigned, detects it: an OLED answers on I2C at 0x3C, otherwise it is the
// 2.13" e-ink (e-ink panels can't be identified over SPI, so other e-ink sizes must be assigned).
// Prints "SCREEN: <code> (auto-detected | assigned)". Returns true if a screen is usable.
bool displayBegin();
const char* displayModelCode();      // code of the screen in use, e.g. "epd-250x122"
// Saves the screen model the server assigns ("" = auto-detect). Returns true when the unit must
// restart to switch to it. Unknown codes (newer hardware than this firmware knows) are ignored.
bool displayAssignModel(const char* code);
bool displayReady();
void displaySleep();                 // owner turned "Screen & light" off
void displayWake();

void displayDashboard(const DashState& s);                 // normal running screen
void displayNotice(const char* text, bool large);          // "Starting...", "Checking CO2 sensor", "Updating.."
void displayMessage(const char* line1, const char* line2); // setup / button prompts
// Setup portal. The OLED alternates between the QR screen (qrPhase) and the text screen;
// the e-paper shows both on one screen and ignores qrPhase.
void displaySetup(bool qrPhase, const char* apName, const char* apPassword);

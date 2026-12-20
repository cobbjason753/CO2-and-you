// Screen interface used by the main sketch. The sketch says WHAT to show; display_oled.cpp or
// display_epaper.cpp (picked in display_config.h) decides HOW to draw it on that panel.
#pragma once
#include "display_config.h"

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
  int mode;              // OLED rotation: 0 CO2, 1 temp, 2 humidity, 3 link status
};

bool displayBegin();                 // call after Wire.begin(); returns true if a screen is usable
bool displayReady();
void displaySleep();                 // owner turned "Screen & light" off
void displayWake();

void displayDashboard(const DashState& s);                 // normal running screen
void displayNotice(const char* text, bool large);          // "Starting...", "Checking CO2 sensor", "Updating.."
void displayMessage(const char* line1, const char* line2); // setup / button prompts
// Setup portal. The OLED alternates between the QR screen (qrPhase) and the text screen;
// the e-paper shows both on one screen and ignores qrPhase.
void displaySetup(bool qrPhase, const char* apName, const char* apPassword);

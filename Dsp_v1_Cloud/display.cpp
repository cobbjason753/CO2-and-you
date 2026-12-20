// Picks the screen driver at start-up and forwards every display call to it.
#include "display.h"
#include <Arduino.h>
#include <Wire.h>
#include <Preferences.h>

namespace oled {
bool begin();
bool ready();
void sleep();
void wake();
void dashboard(const DashState& s);
void notice(const char* text, bool large);
void message(const char* line1, const char* line2);
void setupScreen(bool qrPhase, const char* apName, const char* apPassword);
}
namespace epd {
bool begin(ScreenModel model);
bool ready();
void sleep();
void wake();
void dashboard(const DashState& s);
void notice(const char* text, bool large);
void message(const char* line1, const char* line2);
void setupScreen(bool qrPhase, const char* apName, const char* apPassword);
}

// Codes as reported to the server; index = ScreenModel.
static const char* const MODEL_CODES[SCREEN_MODEL_COUNT] = { "oled-128x64", "epd-250x122" };
static const uint8_t OLED_ADDR = 0x3C;

static int active = -1;   // ScreenModel in use; -1 until displayBegin()

static int modelFromCode(const char* code) {
  if (!code) return -1;
  for (int i = 0; i < SCREEN_MODEL_COUNT; i++)
    if (strcmp(code, MODEL_CODES[i]) == 0) return i;
  return -1;
}

static bool isEpd() { return active != SCREEN_OLED_128x64; }

static ScreenModel detect() {
  Wire.beginTransmission(OLED_ADDR);
  return Wire.endTransmission() == 0 ? SCREEN_OLED_128x64 : SCREEN_EPD_250x122;
}

static String savedCode() {
  Preferences p;
  p.begin("screen", false);
  String code = p.getString("model", "");
  p.end();
  return code;
}

bool displayBegin() {
  String code = savedCode();
  int m = modelFromCode(code.c_str());
  bool assigned = m >= 0;
  if (!assigned) m = detect();
  active = m;
  Serial.printf("SCREEN: %s (%s)\n", MODEL_CODES[m], assigned ? "assigned" : "auto-detected");
  return isEpd() ? epd::begin((ScreenModel)m) : oled::begin();
}

const char* displayModelCode() { return active >= 0 ? MODEL_CODES[active] : ""; }

bool displayAssignModel(const char* code) {
  if (!code) return false;
  int m = code[0] ? modelFromCode(code) : -1;
  if (code[0] && m < 0) {
    static bool told = false;
    if (!told) { Serial.printf("SCREEN: server assigns \"%s\", unknown to this firmware; ignored\n", code); told = true; }
    return false;
  }
  String saved = savedCode();
  if (saved == code) return false;
  Preferences p;
  p.begin("screen", false);
  p.putString("model", code);
  p.end();
  Serial.printf("SCREEN: model %s\n", code[0] ? code : "back to auto-detect");
  // Restart only if the screen in use changes. Back to auto-detect: restart to detect again,
  // unless detection would pick the model already in use.
  int next = m >= 0 ? m : (int)detect();
  return next != active;
}

bool displayReady() { return active >= 0 && (isEpd() ? epd::ready() : oled::ready()); }
void displaySleep() { if (active < 0) return; isEpd() ? epd::sleep() : oled::sleep(); }
void displayWake() { if (active < 0) return; isEpd() ? epd::wake() : oled::wake(); }
void displayDashboard(const DashState& s) { if (active < 0) return; isEpd() ? epd::dashboard(s) : oled::dashboard(s); }
void displayNotice(const char* text, bool large) { if (active < 0) return; isEpd() ? epd::notice(text, large) : oled::notice(text, large); }
void displayMessage(const char* l1, const char* l2) { if (active < 0) return; isEpd() ? epd::message(l1, l2) : oled::message(l1, l2); }
void displaySetup(bool qrPhase, const char* apName, const char* apPassword) {
  if (active < 0) return;
  isEpd() ? epd::setupScreen(qrPhase, apName, apPassword) : oled::setupScreen(qrPhase, apName, apPassword);
}

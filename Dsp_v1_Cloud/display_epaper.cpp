// E-ink panels (black/white, SPI, GxEPD2 driver). Today: the 2.13" 250x122 HAT (LAFVIN /
// Waveshare-compatible). Another panel size = one more line in makeFor() below plus an entry in
// the model table in display.cpp. The layouts are drawn for 250x122 from the top-left corner, so a
// new size also needs its layout checked (W and H below are the layout size).
//
// E-ink is not an OLED: a full refresh takes ~2 s and flashes, a partial one ~0.3 s, and the
// image stays on the glass with no power. So instead of redrawing every loop like the OLED:
//   - each screen is described by a short "key" string, and the panel is only touched when
//     the key changes (new reading, new room name, link status change, setup prompt...);
//   - updates are partial, with a full refresh every EPD_FULL_REFRESH_EVERY updates to clear
//     ghosting;
//   - CO2, temperature and humidity share one screen instead of rotating every 15 s.
#include "display.h"

#include <Arduino.h>
#include <SPI.h>
#include <GxEPD2_BW.h>
#include <Fonts/FreeSans9pt7b.h>
#include <Fonts/FreeSansBold9pt7b.h>
#include <Fonts/FreeSansBold12pt7b.h>
#include <Fonts/FreeSansBold24pt7b.h>
#include <qrcode.h>          // QR generator built into the ESP32 core (ESP-IDF)

namespace epd {

// The GxEPD2 display class is a template per panel controller, so the drawing code below works on
// the Adafruit_GFX base (fonts, text, shapes) and reaches the panel-specific calls through these.
struct Panel {
  Adafruit_GFX* gfx = nullptr;
  void (*init)() = nullptr;
  void (*refresh)(bool partial) = nullptr;   // send the buffer to the glass
  void (*powerOff)() = nullptr;
  void (*hibernate)() = nullptr;
  void (*fullWindow)() = nullptr;
  void (*fill)(uint16_t color) = nullptr;
};

template <class P>
static Panel makePanel() {
  static GxEPD2_BW<P, P::HEIGHT>* d = nullptr;   // allocated only for the panel this unit has
  if (!d) d = new GxEPD2_BW<P, P::HEIGHT>(P(EPD_PIN_CS, EPD_PIN_DC, EPD_PIN_RST, EPD_PIN_BUSY));
  Panel p;
  p.gfx = d;
  p.init = [] { d->init(0, true, 2, false, SPI, SPISettings(4000000, MSBFIRST, SPI_MODE0)); };
  p.refresh = [](bool partial) { d->display(partial); };
  p.powerOff = [] { d->powerOff(); };
  p.hibernate = [] { d->hibernate(); };
  p.fullWindow = [] { d->setFullWindow(); };
  p.fill = [](uint16_t c) { d->fillScreen(c); };
  return p;
}

// Screen model -> GxEPD2 panel class. Add new e-ink panels here.
static bool makeFor(ScreenModel model, Panel& out) {
  switch (model) {
    case SCREEN_EPD_250x122: out = makePanel<EPD_PANEL_213>(); return true;
    default: return false;
  }
}

static Panel panel;
static Adafruit_GFX* g = nullptr;   // drawing target (the panel's frame buffer)
void wake();

static bool epdOK = false;
static bool asleep = false;
static String lastKey;           // what is on the glass now ("" = unknown, force a redraw)
static int partialCount = 0;
static bool needFull = true;     // first draw after power-up / wake must be a full refresh
static bool checked = false;     // printed the CP4 screen-check line yet
static unsigned long lastFullMs = 0;   // millis() of the last full refresh

// Layout size (landscape). See the note at the top about other panel sizes.
static const int W = 250;
static const int H = 122;

bool begin(ScreenModel model) {
  if (!makeFor(model, panel)) return false;
  g = panel.gfx;
  SPI.begin(EPD_PIN_SCK, -1, EPD_PIN_MOSI, EPD_PIN_CS);
  panel.init();
  g->setRotation(3);   // landscape, turned 180 from rotation 1 to match how the panel sits in the case
  g->setTextColor(GxEPD_BLACK);
  g->setTextWrap(false);
  epdOK = true;   // e-paper has no "are you there" query; a missing panel just stays blank
  // The "CP4: e-paper found / NOT found" line (read by the Flash & register page) comes from the
  // first full refresh: a connected panel holds BUSY for ~2-3 s, a missing one doesn't.
  Serial.printf("EPD: init %dx%d. Pins CLK=%d DIN=%d CS=%d DC=%d RST=%d BUSY=%d\n", g->width(), g->height(),
                EPD_PIN_SCK, EPD_PIN_MOSI, EPD_PIN_CS, EPD_PIN_DC, EPD_PIN_RST, EPD_PIN_BUSY);
  Serial.printf("EPD: BUSY pin reads %d at idle (0 expected)\n", digitalRead(EPD_PIN_BUSY));
  return epdOK;
}

bool ready() { return epdOK; }

// ---- helpers ----
static void push() {
  unsigned long t0 = millis();
  bool full = needFull || partialCount >= EPD_FULL_REFRESH_EVERY ||
              millis() - lastFullMs >= EPD_FULL_REFRESH_MS;
  if (full) {
    panel.refresh(false);        // full refresh (also powers the panel off)
    partialCount = 0;
    needFull = false;
    lastFullMs = millis();
  } else {
    panel.refresh(true);         // partial refresh
    panel.powerOff();              // panel keeps the image; saves power and heat near the sensor
    partialCount++;
  }
  unsigned long ms = millis() - t0;
  // A real panel holds BUSY high for ~2 s on a full refresh, ~0.3 s on a partial one.
  Serial.printf("EPD: %s refresh took %lu ms\n", full ? "full" : "partial", ms);
  if (full && !checked) {
    checked = true;
    if (ms >= 500) Serial.println("CP4: e-paper found");
    else Serial.println("CP4: e-paper NOT found (no response: check VCC/GND/RST/BUSY wiring)");
  }
}

// Returns false if this exact screen is already showing.
static bool beginScreen(const String& key) {
  if (!epdOK) return false;
  if (asleep) wake();
  if (key == lastKey) return false;
  // A partial refresh only nudges changed pixels, so going from one kind of screen to another
  // (e.g. the QR setup screen to the dashboard) leaves a ghost of the old one. The first
  // character of the key is the screen type: when it changes, do a full refresh instead.
  if (lastKey.length() == 0 || key.charAt(0) != lastKey.charAt(0)) needFull = true;
  lastKey = key;
  panel.fullWindow();
  panel.fill(GxEPD_WHITE);
  g->setTextColor(GxEPD_BLACK);
  return true;
}

static uint16_t textWidth(const char* s) {
  int16_t x1, y1; uint16_t w, h;
  g->getTextBounds(s, 0, 0, &x1, &y1, &w, &h);
  return w;
}

static void printCentered(const char* s, int baselineY) {
  int16_t x1, y1; uint16_t w, h;
  g->getTextBounds(s, 0, 0, &x1, &y1, &w, &h);
  g->setCursor((W - (int)w) / 2 - x1, baselineY);
  g->print(s);
}

static void printSmall(const char* s, int x, int topY) {   // built-in 6x8 font, y = top of text
  g->setFont(nullptr);
  g->setTextSize(1);
  g->setCursor(x, topY);
  g->print(s);
}

// Header bar: room name (or product name) on the left.
static void drawHeader(const char* name) {
  g->setFont(&FreeSans9pt7b);
  String n = (name && name[0]) ? String(name) : String("CO2 & You");
  while (n.length() > 1 && textWidth(n.c_str()) > W - 8) n.remove(n.length() - 1);
  g->setCursor(4, 15);
  g->print(n);
  g->drawFastHLine(0, 21, W, GxEPD_BLACK);
}

// ---- screens ----
void sleep() {
  if (!epdOK || asleep) return;
  // "Screen & light" off: leave the glass blank, then put the controller in deep sleep.
  panel.fullWindow();
  panel.fill(GxEPD_WHITE);
  panel.refresh(false);
  panel.hibernate();
  asleep = true;
  lastKey = "";
}

void wake() {
  if (!epdOK || !asleep) return;
  asleep = false;      // GxEPD2 resets the controller on the next write after hibernate()
  needFull = true;
  lastKey = "";
}

void notice(const char* text, bool large) {
  if (!beginScreen(String("N|") + text)) return;
  drawHeader("");
  g->setFont(large ? &FreeSansBold12pt7b : &FreeSans9pt7b);
  printCentered(text, 76);
  push();
}

void message(const char* line1, const char* line2) {
  if (!beginScreen(String("M|") + line1 + "|" + line2)) return;
  drawHeader("");
  g->setFont(&FreeSansBold12pt7b);
  printCentered(line1, 62);
  g->setFont(&FreeSans9pt7b);
  printCentered(line2, 92);
  push();
}

static const char* co2Level(int ppm) {   // same thresholds as the status LED
  if (ppm < 800) return "Good";
  if (ppm < 1000) return "Fair";
  return "Ventilate";
}

// CO2 number and level word, in the left part of the screen.
static void drawCo2(int co2) {
  printSmall("CO2", 4, 27);
  char buf[16];
  snprintf(buf, sizeof(buf), "%d", co2);
  g->setFont(&FreeSansBold24pt7b);
  g->setCursor(2, 72);
  g->print(buf);
  int afterNum = g->getCursorX();
  g->setFont(&FreeSans9pt7b);
  g->setCursor(afterNum + 3, 72);
  g->print("ppm");

  // Level word; "Ventilate" in a black box so it stands out across the room
  const char* lvl = co2Level(co2);
  g->setFont(&FreeSansBold12pt7b);
  int lw = textWidth(lvl);
  if (co2 >= 1000) {
    g->fillRoundRect(2, 77, lw + 10, 22, 3, GxEPD_BLACK);
    g->setTextColor(GxEPD_WHITE);
  }
  g->setCursor(7, 95);
  g->print(lvl);
  g->setTextColor(GxEPD_BLACK);
}

static void linkFooter(const DashState& s, char* out, size_t n) {
  switch (s.link) {
    case LINK_NOT_REGISTERED: snprintf(out, n, "Not registered: %s", s.deviceId); break;
    case LINK_CONNECTING:     snprintf(out, n, "Connecting to CobSci..."); break;
    case LINK_NOT_LINKED:     snprintf(out, n, "Add it at cobsci.com with its claim code"); break;
    case LINK_NOT_NAMED:      snprintf(out, n, "Name this room in the CobSci app"); break;
    default:                  out[0] = '\0';
  }
}

// ---- QR code and fitted text ----
static int qrX = 0, qrY = 0, qrBox = 0;

static void drawQr(esp_qrcode_handle_t qr) {
  int size = esp_qrcode_get_size(qr);
  int scale = 3;
  while (scale > 1 && size * scale > qrBox - 8) scale--;   // keep a 4 px quiet zone
  int px = size * scale;
  int ox = qrX + (qrBox - px) / 2;
  int oy = qrY + (qrBox - px) / 2;
  for (int y = 0; y < size; y++)
    for (int x = 0; x < size; x++)
      if (esp_qrcode_get_module(qr, x, y))
        g->fillRect(ox + x * scale, oy + y * scale, scale, scale, GxEPD_BLACK);
}

// Prints s at (x, baseline) in the largest font that fits maxW, starting from fonts[first];
// the built-in font is the last resort.
static void printFit(const char* s, int x, int baselineY, int maxW, int first = 0) {
  static const GFXfont* fonts[] = { &FreeSansBold12pt7b, &FreeSansBold9pt7b, &FreeSans9pt7b };
  for (int i = first; i < 3; i++) {
    g->setFont(fonts[i]);
    int16_t x1, y1; uint16_t w, h;
    g->getTextBounds(s, 0, 0, &x1, &y1, &w, &h);
    if ((int)w <= maxW) {
      g->setCursor(x - x1, baselineY);
      g->print(s);
      return;
    }
  }
  printSmall(s, x, baselineY - 8);
}

// ---- Not in anyone's house yet: CO2 on the left, claim code on the right ----
static void claimScreen(const DashState& s, int co2) {
  char key[96];
  snprintf(key, sizeof(key), "C|%d|%d|%d|%s|%.1f|%d|%s", s.sensorOK, s.hasReading, (co2 + 5) / 10,
           co2Level(co2), s.tempF, (int)lroundf(s.hum), s.claimCode);
  if (!beginScreen(key)) return;

  const int split = 147;   // left part fits "1240 ppm"; right part fits the QR code and the code
  g->setFont(&FreeSans9pt7b);
  g->setCursor(4, 15);
  g->print("CO2 & You");
  g->drawFastHLine(0, 21, split - 5, GxEPD_BLACK);
  if (!s.sensorOK) {
    printFit("Sensor error", 4, 66, split - 8, 1);
  } else if (!s.hasReading) {
    printFit("Warming up...", 4, 66, split - 8, 1);
  } else {
    drawCo2(co2);
    char line[32];
    snprintf(line, sizeof(line), "%.1f F   %d%% humidity", s.tempF, (int)lroundf(s.hum));
    printSmall(line, 4, 110);
  }

  g->drawFastVLine(split, 2, H - 4, GxEPD_BLACK);
  const int cx = split + 1 + (W - split - 1) / 2;   // middle of the right part
  printSmall("Scan to add", cx - 33, 0);
  // All capitals: QR's compact alphanumeric mode, so version 2 (25x25) fits -> 75 px at 3x.
  char url[48];
  snprintf(url, sizeof(url), "HTTPS://APP.COBSCI.COM/C/%s", s.claimCode);
  qrBox = 84; qrX = cx - qrBox / 2; qrY = 9;
  esp_qrcode_config_t cfg = { drawQr, 2, ESP_QRCODE_ECC_LOW };
  esp_qrcode_generate(&cfg, url);
  // The code for typing in, in two groups of four (built-in font at 2x: every letter is distinct)
  char half[5];
  g->setFont(nullptr);
  g->setTextSize(2);
  strlcpy(half, s.claimCode, sizeof(half));
  g->setCursor(cx - 48, 95);
  g->print(half);
  g->setCursor(cx + 2, 95);
  g->print(s.claimCode + 4);
  g->setTextSize(1);
  printSmall("app.cobsci.com", cx - 42, 113);
  push();
}

void dashboard(const DashState& s) {
  char footer[64];
  linkFooter(s, footer, sizeof(footer));
  int co2 = (int)lroundf(s.co2);
  if (s.link == LINK_NOT_LINKED && s.claimCode[0]) {
    claimScreen(s, co2);
    return;
  }
  char key[160];
  // CO2 is drawn exactly, but only redrawn when it moves into a new 10 ppm step, so the panel
  // gets fewer partial updates (and less ghosting) while the reading drifts by a few ppm.
  snprintf(key, sizeof(key), "D|%d|%d|%d|%s|%.1f|%d|%s|%s",
           s.sensorOK, s.hasReading, (co2 + 5) / 10, co2Level(co2), s.tempF, (int)lroundf(s.hum), s.name, footer);
  if (!beginScreen(key)) return;

  drawHeader(s.name);

  if (!s.sensorOK || !s.hasReading) {
    g->setFont(&FreeSansBold12pt7b);
    printCentered(!s.sensorOK ? "Sensor error" : "Warming up...", 66);
    g->setFont(&FreeSans9pt7b);
    if (!s.sensorOK) printCentered("Check wiring", 92);
  } else {
    drawCo2(co2);

    // Right column: temperature and humidity
    const int cx = 166;
    g->drawFastVLine(cx - 8, 26, 72, GxEPD_BLACK);
    printSmall("TEMP", cx, 27);
    char buf[16];
    g->setFont(&FreeSansBold12pt7b);
    snprintf(buf, sizeof(buf), "%.1f", s.tempF);
    g->setCursor(cx, 56);
    g->print(buf);
    int dx = g->getCursorX();
    g->drawCircle(dx + 4, 41, 3, GxEPD_BLACK);   // degree sign (not in the GFX fonts)
    g->setFont(&FreeSans9pt7b);
    g->setCursor(dx + 9, 56);
    g->print("F");

    printSmall("HUMIDITY", cx, 64);
    g->setFont(&FreeSansBold12pt7b);
    snprintf(buf, sizeof(buf), "%d%%", (int)lroundf(s.hum));
    g->setCursor(cx, 93);
    g->print(buf);
  }

  if (footer[0]) {
    g->drawFastHLine(0, 104, W, GxEPD_BLACK);
    printSmall(footer, 4, 110);
  }
  push();
}

// ---- Setup portal: QR and join details on one screen ----
void setupScreen(bool qrPhase, const char* apName, const char* apPassword) {
  (void)qrPhase;   // everything fits on one screen; no need to alternate (and re-flash) every 8 s
  if (!beginScreen(String("S|") + apName + "|" + apPassword)) return;

  // Left: QR in the standard WiFi format, understood by the iPhone and Android camera apps
  printSmall("Scan to set up", 4, 2);
  char payload[80];
  snprintf(payload, sizeof(payload), "WIFI:T:WPA;S:%s;P:%s;;", apName, apPassword);
  qrX = 0; qrY = 14; qrBox = 96;
  esp_qrcode_config_t cfg = { drawQr, 3, ESP_QRCODE_ECC_LOW };   // version 3 = 29x29 -> 87 px at 3x
  esp_qrcode_generate(&cfg, payload);
  g->drawFastVLine(98, 4, H - 8, GxEPD_BLACK);

  // Right: the same details in large type, for typing them in by hand. The network name is
  // split like on the OLED ("CO2AndYou-" / "1A2B"): in one piece it is too wide for large type.
  const int tx = 101, tw = W - tx - 2;
  printSmall("No camera? Join WiFi:", tx, 0);
  char prefix[16];
  size_t dash = strlen(apName);
  const char* d = strrchr(apName, '-');
  if (d) dash = (size_t)(d - apName) + 1;
  snprintf(prefix, sizeof(prefix), "%.*s", (int)min(dash, sizeof(prefix) - 1), apName);
  printFit(prefix, tx, 24, tw, 1);   // 9 pt: the part that never changes
  printFit(apName + strlen(prefix), tx, 44, tw);
  printSmall("Password:", tx, 48);
  printFit(apPassword, tx, 75, tw);
  printSmall("If no page opens, go to:", tx, 84);
  printFit("192.168.4.1", tx, 112, tw);
  push();
}

}  // namespace epd

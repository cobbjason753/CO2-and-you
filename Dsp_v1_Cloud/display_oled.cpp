// 0.96" SSD1306 OLED, 128x64, I2C 0x3C. Drawing code moved here unchanged from Dsp_v1_Cloud.ino.
#include "display.h"
#if DISPLAY_TYPE == DISPLAY_OLED

#include <Arduino.h>
#include <Wire.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>
#include <qrcode.h>          // QR generator built into the ESP32 core (ESP-IDF)

#define SCREEN_WIDTH 128
#define SCREEN_HEIGHT 64
static Adafruit_SSD1306 display(SCREEN_WIDTH, SCREEN_HEIGHT, &Wire, -1);
static bool oledOK = false;
static bool screenBlanked = false;   // OLED panel currently powered down

bool displayBegin() {
  oledOK = display.begin(SSD1306_SWITCHCAPVCC, 0x3C);
  Serial.println(oledOK ? "CP4: OLED found" : "CP4: OLED NOT found");
  if (oledOK) display.setTextColor(SSD1306_WHITE);
  return oledOK;
}

bool displayReady() { return oledOK; }

// "Screen & light" off: power the OLED panel down (also avoids burn-in) until something
// needs to be shown again. Setup screens and the button countdown wake it regardless.
void displaySleep() {
  if (!oledOK || screenBlanked) return;
  display.clearDisplay();
  display.display();
  display.ssd1306_command(SSD1306_DISPLAYOFF);
  screenBlanked = true;
}

void displayWake() {
  if (!oledOK || !screenBlanked) return;
  display.ssd1306_command(SSD1306_DISPLAYON);
  screenBlanked = false;
}

void displayNotice(const char* text, bool large) {
  if (!oledOK) return;
  displayWake();
  display.clearDisplay();
  display.setTextColor(SSD1306_WHITE);
  display.setTextSize(large ? 2 : 1);
  display.setCursor(0, 20);
  display.println(text);
  display.display();
}

void displayMessage(const char* line1, const char* line2) {
  if (!oledOK) return;
  displayWake();
  display.clearDisplay();
  display.setTextColor(SSD1306_WHITE);
  display.setTextSize(1);
  display.setCursor(0, 16); display.println(line1);
  display.setCursor(0, 32); display.println(line2);
  display.display();
}

void displayDashboard(const DashState& s) {
  if (!oledOK) return;
  displayWake();

  display.clearDisplay();
  display.setTextSize(1);
  display.setCursor(0, 0);

  if (!s.sensorOK) {
    display.println("Sensor error");
    display.setCursor(0, 20);
    display.println("Check wiring");
    display.display();
    return;
  }

  if (s.mode == 3) {
    if (s.link == LINK_NOT_REGISTERED) {
      display.println("Not registered");
      display.setCursor(0, 20);
      display.println("Contact support with");
      display.println(s.deviceId);
    } else if (s.link == LINK_CONNECTING) {
      // Until the server has replied once we don't know whether this unit is linked or named.
      display.println("Connecting...");
      display.setCursor(0, 20);
      display.println("Sending first");
      display.println("readings to");
      display.println("CobSci");
    } else if (s.link == LINK_NOT_LINKED) {
      display.println("Not linked yet");
      display.setCursor(0, 20);
      display.println("Add it at cobsci.com");
      display.println("with the claim code");
      display.println("on its label");
    } else {
      display.println("Not named yet");
      display.setCursor(0, 20);
      display.println("Name this room in");
      display.println("the CobSci app");
    }
    display.display();
    return;
  }

  if (!s.hasReading) {
    display.println("Warming up...");
    display.display();
    return;
  }

  String label;
  String bigValue;
  String unit;

  if (s.mode == 0) {
    label = "CO2";
    bigValue = String((int)s.co2);
    unit = "ppm";
  } else if (s.mode == 1) {
    label = "TEMP";
    bigValue = String(s.tempF, 1);
    unit = "F";
  } else {
    label = "HUMIDITY";
    bigValue = String(s.hum, 1);
    unit = "%";
  }

  display.print(label);
  if (s.name[0]) {             // room name from the portal, right-aligned
    int16_t nx, ny; uint16_t nw, nh;
    String name = String(s.name).substring(0, 12);
    display.getTextBounds(name, 0, 0, &nx, &ny, &nw, &nh);
    display.setCursor(SCREEN_WIDTH - nw, 0);
    display.print(name);
  }
  display.println();

  display.setTextSize(4);
  int16_t x1, y1;
  uint16_t w, h;
  display.getTextBounds(bigValue, 0, 0, &x1, &y1, &w, &h);
  int xPos = (SCREEN_WIDTH - w) / 2;
  display.setCursor(xPos, 22);
  display.println(bigValue);

  display.setTextSize(1);
  display.setCursor(0, 56);
  display.println(unit);

  display.display();
}

// ---- Setup screens ----
static int qrOffsetX = 0, qrOffsetY = 0;

static void drawQrOnDisplay(esp_qrcode_handle_t qr) {
  int size = esp_qrcode_get_size(qr);
  int scale = (size * 2 <= 60) ? 2 : 1;
  int px = size * scale;
  // QR scanners expect dark modules on a light background with a margin, so draw a white panel
  display.fillRect(qrOffsetX, qrOffsetY, 64, 64, SSD1306_WHITE);
  int ox = qrOffsetX + (64 - px) / 2;
  int oy = qrOffsetY + (64 - px) / 2;
  for (int y = 0; y < size; y++)
    for (int x = 0; x < size; x++)
      if (esp_qrcode_get_module(qr, x, y))
        display.fillRect(ox + x * scale, oy + y * scale, scale, scale, SSD1306_BLACK);
}

void displaySetup(bool qrPhase, const char* apName, const char* apPassword) {
  if (!oledOK) return;
  displayWake();
  display.clearDisplay();
  display.setTextColor(SSD1306_WHITE);
  display.setTextSize(1);

  if (qrPhase) {
    // Standard WiFi QR format, understood by the iPhone and Android camera apps
    char payload[80];
    snprintf(payload, sizeof(payload), "WIFI:T:WPA;S:%s;P:%s;;", apName, apPassword);
    qrOffsetX = 0; qrOffsetY = 0;
    esp_qrcode_config_t cfg = { drawQrOnDisplay, 3, ESP_QRCODE_ECC_LOW };   // version 3 = 29x29, fits at 2x
    esp_qrcode_generate(&cfg, payload);

    display.setTextColor(SSD1306_WHITE);
    display.setTextSize(1);
    display.setCursor(70, 4);  display.println("SETUP");
    display.setCursor(70, 22); display.println("Scan with");
    display.setCursor(70, 32); display.println("phone");
    display.setCursor(70, 42); display.println("camera");
  } else {
    display.setCursor(0, 0);  display.println("No camera? Join WiFi:");
    display.setCursor(0, 12); display.println(apName);
    display.setCursor(0, 26); display.println("Password:");
    display.setCursor(0, 36); display.println(apPassword);
    display.setCursor(0, 52); display.println("Open 192.168.4.1");
  }
  display.display();
}

#endif  // DISPLAY_OLED

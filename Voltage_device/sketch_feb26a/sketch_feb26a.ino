#include <Wire.h>
#include <LiquidCrystal_I2C.h>
#include <math.h>

#include <WiFi.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>

/* ------------------ Pins ------------------ */
#define ADC_PIN 34

/* ------------------ WiFi + MQTT ------------------ */
#define WIFI_SSID     "Akalanka"
#define WIFI_PASSWORD "12345678"

#define MQTT_BROKER   "192.168.90.253"
#define MQTT_PORT     1883

/* ------------------ Sampling ------------------ */
#define FS                 1000
#define F_EXPECT           50
#define CYCLES_FOR_MEAN    10
#define SAMPLES_PER_CYCLE  (FS / F_EXPECT)
#define TOTAL_SAMPLES      (SAMPLES_PER_CYCLE * CYCLES_FOR_MEAN)

/* ------------------ ADC/Scaling ------------------ */
#define ADC_MAX            4095.0
#define VREF               3.3

#define VOLTAGE_DIV        0.66
#define BIAS_VOLTAGE       1.65

#define ZMPT_SENSITIVITY   0.00388
#define SLOPE_COM          1.0

/* ------------------ LCD ------------------ */
LiquidCrystal_I2C lcd(0x27, 16, 2);

/* ------------------ Buffers ------------------ */
float x[TOTAL_SAMPLES];

/* ------------------ MQTT ------------------ */
WiFiClient espClient;
PubSubClient mqttClient(espClient);

const char* topicMasterMetrics = "ilm/master/metrics";

/* ------------------ Timers ------------------ */
unsigned long lastWiFiAttempt = 0;
unsigned long lastMQTTAttempt = 0;
unsigned long lastPublishTime = 0;

/* Convert ADC reading to mains volts (instantaneous) */
static inline float adcToMainsVolts(int adcValue) {
  float v_adc    = (adcValue / ADC_MAX) * VREF;
  float v_sensor = v_adc / VOLTAGE_DIV;
  float v_center = v_sensor - BIAS_VOLTAGE;
  float v_mains  = (v_center / ZMPT_SENSITIVITY) * SLOPE_COM;
  return v_mains;
}

/* Acquire block of samples at FS */
void sampleBlock() {
  const uint32_t Ts_us = 1000000UL / FS;
  uint32_t t = micros();

  for (int i = 0; i < TOTAL_SAMPLES; i++) {
    int a = analogRead(ADC_PIN);
    x[i] = adcToMainsVolts(a);

    while ((uint32_t)(micros() - t) < Ts_us) {}
    t += Ts_us;
  }
}

float computeMean(const float *arr, int n) {
  double s = 0.0;
  for (int i = 0; i < n; i++) s += arr[i];
  return (float)(s / n);
}

float computeRMS_centered(float mean) {
  double ss = 0.0;
  for (int i = 0; i < TOTAL_SAMPLES; i++) {
    float v = x[i] - mean;
    ss += (double)v * (double)v;
  }
  return (float)sqrt(ss / (double)TOTAL_SAMPLES);
}

float estimateFreqZeroCross(float mean) {
  double tPrev = -1.0;
  double periodSum = 0.0;
  int periodCount = 0;

  for (int i = 1; i < TOTAL_SAMPLES; i++) {
    float y0 = x[i - 1] - mean;
    float y1 = x[i] - mean;

    if (y0 < 0.0f && y1 >= 0.0f) {
      float denom = y1 - y0;
      if (fabs(denom) < 1e-12f) continue;

      float frac = (-y0) / denom;
      double tCross = ((double)(i - 1) + (double)frac) / (double)FS;

      if (tPrev >= 0.0) {
        double T = tCross - tPrev;
        if (T > (1.0 / 70.0) && T < (1.0 / 40.0)) {
          periodSum += T;
          periodCount++;
        }
      }
      tPrev = tCross;
    }
  }

  if (periodCount < 1) return 0.0f;

  double Tavg = periodSum / (double)periodCount;
  return (float)(1.0 / Tavg);
}

const char* classifyDisturbance(float Vrms) {
  const float Vnom = 230.0;

  if (0.90f * Vnom <= Vrms && Vrms <= 1.10f * Vnom) return "VOLT NORMAL";
  else if (Vrms <= 0.10f * Vnom) return "INTERRUPT";
  else if (Vrms < 0.90f * Vnom) return "VOLT SAG";
  else return "VOLT SWELL";
}

void printLinePadded(uint8_t col, uint8_t row, const char* text) {
  lcd.setCursor(col, row);
  lcd.print(text);
  int len = strlen(text);
  for (int i = len; i < 16 - col; i++) lcd.print(' ');
}

void showStatusScreen(const char* line1, const char* line2) {
  lcd.clear();
  printLinePadded(0, 0, line1);
  printLinePadded(0, 1, line2);
}

void updateLCD(float Vrms, float freq, const char* status, bool wifiOK, bool mqttOK) {
  char line1[17];
  char line2[17];

  snprintf(line1, sizeof(line1), "%6.1fV %5.2fHz", Vrms, freq);

  if (!wifiOK) {
    snprintf(line2, sizeof(line2), "WiFi DOWN");
  } else if (!mqttOK) {
    snprintf(line2, sizeof(line2), "MQTT DOWN");
  } else {
    snprintf(line2, sizeof(line2), "%s", status);
  }

  lcd.setCursor(0, 0);
  lcd.print(line1);
  for (int i = strlen(line1); i < 16; i++) lcd.print(' ');

  lcd.setCursor(0, 1);
  lcd.print(line2);
  for (int i = strlen(line2); i < 16; i++) lcd.print(' ');
}

void connectWiFiNonBlocking() {
  if (WiFi.status() == WL_CONNECTED) return;

  unsigned long now = millis();
  if (now - lastWiFiAttempt < 5000) return;

  lastWiFiAttempt = now;

  Serial.println("Attempting WiFi connection...");
  WiFi.disconnect(true, true);
  delay(200);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
}

void connectMQTTNonBlocking() {
  if (WiFi.status() != WL_CONNECTED) return;
  if (mqttClient.connected()) return;

  unsigned long now = millis();
  if (now - lastMQTTAttempt < 2000) return;

  lastMQTTAttempt = now;

  Serial.print("Connecting MQTT... ");
  if (mqttClient.connect("esp32-master")) {
    Serial.println("connected");
  } else {
    Serial.print("failed, rc=");
    Serial.println(mqttClient.state());
  }
}

void sendMasterToMQTT(float Vrms, float freq) {
  if (!mqttClient.connected()) return;

  StaticJsonDocument<128> doc;
  doc["voltage_rms"] = Vrms;
  doc["frequency"] = freq;

  char payload[128];
  serializeJson(doc, payload, sizeof(payload));

  bool ok = mqttClient.publish(topicMasterMetrics, payload);

  Serial.print("Published master metrics: ");
  Serial.println(ok ? "OK" : "FAILED");
}

void setup() {
  Serial.begin(115200);
  delay(500);

  analogReadResolution(12);
  analogSetAttenuation(ADC_11db);

  Wire.begin(21, 22);

  lcd.init();
  lcd.backlight();
  showStatusScreen("PQ Monitor", "Starting...");
  delay(1000);

  WiFi.mode(WIFI_STA);
  mqttClient.setServer(MQTT_BROKER, MQTT_PORT);

  showStatusScreen("Connecting...", "WiFi/MQTT");
  connectWiFiNonBlocking();
}

void loop() {
  bool wifiOK = (WiFi.status() == WL_CONNECTED);

  if (!wifiOK) {
    connectWiFiNonBlocking();
  } else {
    static bool printedIP = false;
    if (!printedIP) {
      Serial.println("WiFi Connected");
      Serial.print("ESP32 IP: ");
      Serial.println(WiFi.localIP());
      printedIP = true;
    }

    connectMQTTNonBlocking();
    mqttClient.loop();
  }

  // If WiFi disconnects later, allow IP print again on next connect
  if (!wifiOK) {
    static bool resetIPPrint = true;
    resetIPPrint = true;
  }

  sampleBlock();

  float mean = computeMean(x, TOTAL_SAMPLES);
  float Vrms = computeRMS_centered(mean);
  float freq = estimateFreqZeroCross(mean);

  const char* status = classifyDisturbance(Vrms);

  updateLCD(Vrms, freq, status, wifiOK, mqttClient.connected());

  Serial.print("Vrms=");
  Serial.print(Vrms, 2);
  Serial.print(" V, f=");
  Serial.print(freq, 2);
  Serial.print(" Hz, ");
  Serial.print(status);
  Serial.print(" | WiFi=");
  Serial.print(wifiOK ? "OK" : "DOWN");
  Serial.print(" | MQTT=");
  Serial.println(mqttClient.connected() ? "OK" : "DOWN");

  if (millis() - lastPublishTime >= 1000) {
    lastPublishTime = millis();
    if (mqttClient.connected()) {
      sendMasterToMQTT(Vrms, freq);
    }
  }

  delay(200);
}

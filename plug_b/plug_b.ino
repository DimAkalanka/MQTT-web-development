#include <WiFi.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <math.h>

// ================== USER SETTINGS ==================
#define WIFI_SSID "Akalanka"
#define WIFI_PASSWORD "12345678"

// MQTT broker = your Node.js/MQTT broker PC IP
#define MQTT_BROKER "192.168.90.253"
#define MQTT_PORT 1883

#define DEVICE_ID "plug_b"

// Relay control pin
#define RELAY_PIN 8
#define RELAY_ON  LOW
#define RELAY_OFF HIGH
// ===================================================

// Sensor pins
#define SENSOR_PIN 2
#define IMPULSE_PIN 3

#define VREF 3.3
#define SENSOR_SENSITIVITY 0.066
#define BIAS_VOLTAGE 2.5
#define SAMPLING_INTERVAL_US 400
#define SAMPLES_PER_WINDOW 2500

#define INTERCEPT -0.0354
#define SLOPE1 0.9572
#define SLOPE2 -0.016

#define IMPULSE_THRESHOLD 3.0
const float ADC_RESOLUTION = 4095.0;

// Buffers
float currentSamples[SAMPLES_PER_WINDOW];
unsigned long timestamps[SAMPLES_PER_WINDOW];

int sampleIndex = 0;
unsigned long lastSampleTime = 0;

bool impulseDetected = false;
bool impulseHigh = false;
unsigned long impulseMidTimestamp = 0;

// MQTT/WiFi
WiFiClient espClient;
PubSubClient mqttClient(espClient);

char topicMetrics[64];
char topicControl[64];
char topicState[64];

// -------------------- Helpers --------------------
void setRelay(bool on) {
  digitalWrite(RELAY_PIN, on ? RELAY_ON : RELAY_OFF);
}

void publishState(bool on) {
  StaticJsonDocument<128> doc;
  doc["is_on"] = on ? 1 : 0;

  char payload[128];
  serializeJson(doc, payload, sizeof(payload));

  mqttClient.publish(topicState, payload, true);
}

void mqttCallback(char* topic, byte* payload, unsigned int length) {
  char msg[256];
  if (length >= sizeof(msg)) length = sizeof(msg) - 1;

  memcpy(msg, payload, length);
  msg[length] = '\0';

  Serial.print("MQTT message on topic: ");
  Serial.println(topic);
  Serial.print("Payload: ");
  Serial.println(msg);

  StaticJsonDocument<256> doc;
  DeserializationError err = deserializeJson(doc, msg);
  if (err) {
    Serial.println("JSON parse error in MQTT callback");
    return;
  }

  if (String(topic) == topicControl) {
    int is_on = doc["is_on"] | 1;
    bool relayOn = (is_on == 1);

    setRelay(relayOn);
    publishState(relayOn);

    Serial.print("Relay changed from MQTT. is_on = ");
    Serial.println(is_on);
  }
}

void connectWiFi() {
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  Serial.print("Connecting WiFi");
  while (WiFi.status() != WL_CONNECTED) {
    Serial.print(".");
    delay(500);
  }
  Serial.println("\nWiFi Connected");
  Serial.print("IP: ");
  Serial.println(WiFi.localIP());
}

void connectMQTT() {
  while (!mqttClient.connected()) {
    Serial.print("Connecting MQTT...");

    String clientId = String("esp32-") + DEVICE_ID;

    if (mqttClient.connect(clientId.c_str())) {
      Serial.println("connected");

      mqttClient.subscribe(topicControl);
      Serial.print("Subscribed to: ");
      Serial.println(topicControl);

      // publish current state once after connect
      publishState(true);
    } else {
      Serial.print("failed, rc=");
      Serial.print(mqttClient.state());
      Serial.println(" retrying in 2 seconds");
      delay(2000);
    }
  }
}

void sendPlugMetrics(float currentRMS, float powerW, float pf) {
  if (!mqttClient.connected()) return;

  StaticJsonDocument<256> doc;
  doc["current_rms"] = currentRMS;
  doc["active_power"] = powerW;
  doc["power_factor"] = pf;

  char payload[256];
  serializeJson(doc, payload, sizeof(payload));

  bool ok = mqttClient.publish(topicMetrics, payload);
  Serial.print("Published plug metrics: ");
  Serial.println(ok ? "OK" : "FAILED");
}

// -------------------- Setup --------------------
void setup() {
  Serial.begin(19200);

  analogReadResolution(12);
  analogSetAttenuation(ADC_11db);

  pinMode(RELAY_PIN, OUTPUT);
  setRelay(true);   // default ON

  snprintf(topicMetrics, sizeof(topicMetrics), "ilm/plug/%s/metrics", DEVICE_ID);
  snprintf(topicControl, sizeof(topicControl), "ilm/plug/%s/control", DEVICE_ID);
  snprintf(topicState, sizeof(topicState), "ilm/plug/%s/state", DEVICE_ID);

  connectWiFi();

  mqttClient.setServer(MQTT_BROKER, MQTT_PORT);
  mqttClient.setCallback(mqttCallback);
}

// -------------------- Loop --------------------
void loop() {
  if (WiFi.status() != WL_CONNECTED) {
    connectWiFi();
  }

  if (!mqttClient.connected()) {
    connectMQTT();
  }

  mqttClient.loop();

  // 1) Detect impulse
  if (!impulseDetected) {
    int impulseADC = analogRead(IMPULSE_PIN);
    float impulseVoltage = (impulseADC / ADC_RESOLUTION) * VREF;
    unsigned long now = micros();

    static unsigned long riseTime = 0;
    if (!impulseHigh && impulseVoltage > IMPULSE_THRESHOLD) {
      riseTime = now;
      impulseHigh = true;
    }

    if (impulseHigh && impulseVoltage < IMPULSE_THRESHOLD) {
      unsigned long fallTime = now;
      unsigned long pulseWidth = fallTime - riseTime;
      impulseMidTimestamp = riseTime + (pulseWidth / 2);
      impulseDetected = true;
      impulseHigh = false;
    }
    return;
  }

  // 2) Sample current
  if (micros() - lastSampleTime >= SAMPLING_INTERVAL_US) {
    lastSampleTime = micros();

    int adcValue = analogRead(SENSOR_PIN);
    float voltage = (adcValue / ADC_RESOLUTION) * VREF / 0.954;
    float current = (voltage - BIAS_VOLTAGE) / SENSOR_SENSITIVITY;

    if (sampleIndex < SAMPLES_PER_WINDOW) {
      currentSamples[sampleIndex] = current;
      timestamps[sampleIndex] = lastSampleTime;
      sampleIndex++;
    }

    // 3) Process window
    if (sampleIndex >= SAMPLES_PER_WINDOW) {
      float sum = 0.0;
      for (int i = 0; i < SAMPLES_PER_WINDOW; i++) sum += currentSamples[i];
      float mean = sum / SAMPLES_PER_WINDOW;

      float sumSquares = 0.0;
      for (int i = 0; i < SAMPLES_PER_WINDOW; i++) {
        float centered = currentSamples[i] - mean;
        sumSquares += centered * centered;
        currentSamples[i] = centered;
      }

      float currentRMS = sqrt(sumSquares / SAMPLES_PER_WINDOW);
      currentRMS = (SLOPE2 * currentRMS * currentRMS) + (SLOPE1 * currentRMS) + INTERCEPT;

      unsigned long zeroCrossTime = 0;
      for (int i = 1; i < SAMPLES_PER_WINDOW; i++) {
        if (currentSamples[i - 1] < 0 && currentSamples[i] >= 0) {
          float slope = currentSamples[i] - currentSamples[i - 1];
          if (slope != 0) {
            float fraction = -currentSamples[i - 1] / slope;
            zeroCrossTime = timestamps[i - 1] +
                            (unsigned long)(fraction * (timestamps[i] - timestamps[i - 1]));
          }
          break;
        }
      }

      float time_diff_us = (float)(zeroCrossTime - impulseMidTimestamp);
      float time_diff_s = fmod(time_diff_us, 5000.0) / 1e6;
      float phase_diff_deg = time_diff_s * 18000.0;
      float phase_diff_rad = phase_diff_deg * (M_PI / 180.0);

      float pf = cos(phase_diff_rad);

      // still using nominal voltage locally for power estimation
      float powerW = 230.0 * currentRMS * pf;

      Serial.print("Irms=");
      Serial.print(currentRMS, 3);
      Serial.print(" A  PF=");
      Serial.print(pf, 3);
      Serial.print("  P=");
      Serial.print(powerW, 1);
      Serial.println(" W");

      // 4) Send by MQTT
      sendPlugMetrics(currentRMS, powerW, pf);

      // reset
      sampleIndex = 0;
      impulseDetected = false;
    }
  }
}

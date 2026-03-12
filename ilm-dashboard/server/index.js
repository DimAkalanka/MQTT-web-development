const express = require("express");
const cors = require("cors");
const http = require("http");
const { Server } = require("socket.io");
const mqtt = require("mqtt");

const db = require("./db");

const app = express();
app.use(cors());
app.use(express.json());

const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

// ======================================================
// MQTT CONFIG
// ======================================================
const MQTT_BROKER_URL = "mqtt://192.168.90.253:1883";
// If broker runs on another PC:
// const MQTT_BROKER_URL = "mqtt://192.168.8.100:1883";

const mqttClient = mqtt.connect(MQTT_BROKER_URL);

mqttClient.on("connect", () => {
  console.log("Connected to MQTT broker");

  // Subscribe to master metrics
  mqttClient.subscribe("ilm/master/metrics", (err) => {
    if (err) console.error("Failed to subscribe to ilm/master/metrics:", err.message);
    else console.log("Subscribed: ilm/master/metrics");
  });

  // Subscribe to all plug metrics
  mqttClient.subscribe("ilm/plug/+/metrics", (err) => {
    if (err) console.error("Failed to subscribe to plug metrics:", err.message);
    else console.log("Subscribed: ilm/plug/+/metrics");
  });

  // Optional: subscribe to state acknowledgements from plugs
  mqttClient.subscribe("ilm/plug/+/state", (err) => {
    if (err) console.error("Failed to subscribe to plug states:", err.message);
    else console.log("Subscribed: ilm/plug/+/state");
  });
});

mqttClient.on("error", (err) => {
  console.error("MQTT error:", err.message);
});

mqttClient.on("reconnect", () => {
  console.log("Reconnecting to MQTT broker...");
});

mqttClient.on("message", (topic, messageBuffer) => {
  console.log("MQTT RX:", topic, messageBuffer.toString());
  try {
    const message = messageBuffer.toString();
    const payload = JSON.parse(message);

    // ======================================================
    // MASTER METRICS
    // Topic: ilm/master/metrics
    // Payload: { voltage_rms, frequency }
    // ======================================================
    if (topic === "ilm/master/metrics") {
      const { voltage_rms, frequency } = payload;

      if (typeof voltage_rms !== "number" || typeof frequency !== "number") {
        console.log("Invalid master payload:", payload);
        return;
      }

      db.prepare(`
        INSERT INTO master_metrics (id, voltage_rms, frequency, updated_at)
        VALUES (1, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          voltage_rms = excluded.voltage_rms,
          frequency = excluded.frequency,
          updated_at = excluded.updated_at
      `).run(voltage_rms, frequency, new Date().toISOString());

      io.emit("master_metrics", {
        voltage_rms,
        frequency,
      });

      console.log("Master metrics updated:", payload);
      return;
    }

    // ======================================================
    // PLUG METRICS
    // Topic: ilm/plug/plug_a/metrics
    // Topic: ilm/plug/plug_b/metrics
    // Payload: { current_rms, active_power, power_factor }
    // ======================================================
    const plugMetricsMatch = topic.match(/^ilm\/plug\/([^/]+)\/metrics$/);
    if (plugMetricsMatch) {
      const device_id = plugMetricsMatch[1];
      const { current_rms, active_power, power_factor } = payload;

      if (
        typeof current_rms !== "number" ||
        typeof active_power !== "number" ||
        typeof power_factor !== "number"
      ) {
        console.log(`Invalid plug payload for ${device_id}:`, payload);
        return;
      }

      db.prepare(`
        INSERT INTO latest_metrics(device_id, current_rms, active_power, power_factor, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(device_id) DO UPDATE SET
          current_rms = excluded.current_rms,
          active_power = excluded.active_power,
          power_factor = excluded.power_factor,
          updated_at = excluded.updated_at
      `).run(device_id, current_rms, active_power, power_factor, new Date().toISOString());

      const master = db
        .prepare("SELECT voltage_rms, frequency FROM master_metrics WHERE id=1")
        .get();

      io.to(device_id).emit("metrics", {
        device_id,
        voltage_rms: master?.voltage_rms ?? null,
        frequency: master?.frequency ?? null,
        current_rms,
        active_power,
        power_factor,
      });

      console.log(`Plug metrics updated for ${device_id}:`, payload);
      return;
    }

    // ======================================================
    // OPTIONAL PLUG STATE FEEDBACK
    // Topic: ilm/plug/plug_a/state
    // Topic: ilm/plug/plug_b/state
    // Payload: { is_on }
    // ======================================================
    const plugStateMatch = topic.match(/^ilm\/plug\/([^/]+)\/state$/);
    if (plugStateMatch) {
      const device_id = plugStateMatch[1];
      const { is_on } = payload;

      if (is_on !== 0 && is_on !== 1) {
        console.log(`Invalid state payload for ${device_id}:`, payload);
        return;
      }

      db.prepare(`
        INSERT INTO device_state(device_id, is_on, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(device_id) DO UPDATE SET
          is_on = excluded.is_on,
          updated_at = excluded.updated_at
      `).run(device_id, is_on, new Date().toISOString());

      io.to(device_id).emit("state", { device_id, is_on });

      console.log(`State feedback updated for ${device_id}:`, payload);
      return;
    }
  } catch (err) {
    console.error("MQTT message handling error:", err.message);
  }
});

// ======================================================
// REST API
// ======================================================

// Devices list
app.get("/api/devices", (req, res) => {
  const rows = db.prepare("SELECT id, name FROM devices").all();
  res.json(rows);
});

// Latest metrics for one device
app.get("/api/metrics/:deviceId", (req, res) => {
  const { deviceId } = req.params;

  const master = db
    .prepare("SELECT voltage_rms, frequency, updated_at FROM master_metrics WHERE id=1")
    .get();

  const plug = db.prepare(`
    SELECT device_id, current_rms, active_power, power_factor, updated_at
    FROM latest_metrics
    WHERE device_id=?
  `).get(deviceId);

  res.json({
    device_id: deviceId,
    voltage_rms: master?.voltage_rms ?? null,
    frequency: master?.frequency ?? null,
    current_rms: plug?.current_rms ?? null,
    active_power: plug?.active_power ?? null,
    power_factor: plug?.power_factor ?? null,
    updated_at: plug?.updated_at ?? master?.updated_at ?? null,
  });
});

// PQ events for one device
app.get("/api/events/:deviceId", (req, res) => {
  const { deviceId } = req.params;
  const rows = db
    .prepare("SELECT * FROM pq_events WHERE device_id=? ORDER BY occurred_at DESC LIMIT 50")
    .all(deviceId);
  res.json(rows);
});

// Reports list for one device
app.get("/api/reports/:deviceId", (req, res) => {
  const { deviceId } = req.params;
  const rows = db
    .prepare(`
      SELECT report_date, total_energy_kwh, avg_power_w, event_count
      FROM daily_reports
      WHERE device_id=?
      ORDER BY report_date DESC
      LIMIT 30
    `)
    .all(deviceId);
  res.json(rows);
});

// Download report as JSON
app.get("/api/reports/:deviceId/:date/download", (req, res) => {
  const { deviceId, date } = req.params;
  const row = db
    .prepare("SELECT * FROM daily_reports WHERE device_id=? AND report_date=?")
    .get(deviceId, date);

  if (!row) {
    return res.status(404).json({ error: "Report not found" });
  }

  res.setHeader("Content-Disposition", `attachment; filename=${deviceId}_${date}.json`);
  res.json(row);
});

// ======================================================
// DEVICE ON/OFF STATE
// ======================================================

// Get current ON/OFF state
app.get("/api/state/:deviceId", (req, res) => {
  const { deviceId } = req.params;

  const row = db
    .prepare("SELECT device_id, is_on, updated_at FROM device_state WHERE device_id=?")
    .get(deviceId);

  res.json(row || { device_id: deviceId, is_on: 1 });
});

// Update ON/OFF state and publish MQTT control command
app.post("/api/state/:deviceId", (req, res) => {
  const { deviceId } = req.params;
  const { is_on } = req.body;

  if (is_on !== 0 && is_on !== 1) {
    return res.status(400).json({ error: "is_on must be 0 or 1" });
  }

  db.prepare(`
    INSERT INTO device_state(device_id, is_on, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(device_id) DO UPDATE SET
      is_on = excluded.is_on,
      updated_at = excluded.updated_at
  `).run(deviceId, is_on, new Date().toISOString());

  // Publish control command to plug
  mqttClient.publish(
    `ilm/plug/${deviceId}/control`,
    JSON.stringify({ is_on }),
    { qos: 1 },
    (err) => {
      if (err) {
        console.error(`Failed to publish control for ${deviceId}:`, err.message);
      } else {
        console.log(`Control command sent to ${deviceId}: is_on=${is_on}`);
      }
    }
  );

  // Notify frontend immediately
  io.to(deviceId).emit("state", { device_id: deviceId, is_on });

  res.json({ device_id: deviceId, is_on });
});

// ======================================================
// SOCKET.IO
// ======================================================
io.on("connection", (socket) => {
  console.log("Client connected:", socket.id);

  socket.on("subscribe", (deviceId) => {
    socket.join(deviceId);
    console.log(`Socket ${socket.id} subscribed to ${deviceId}`);
  });

  socket.on("unsubscribe", (deviceId) => {
    socket.leave(deviceId);
    console.log(`Socket ${socket.id} unsubscribed from ${deviceId}`);
  });

  socket.on("disconnect", () => {
    console.log("Client disconnected:", socket.id);
  });
});

// ======================================================
// START SERVER
// ======================================================
const PORT = 5000;
server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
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
const mqttClient = mqtt.connect(MQTT_BROKER_URL);

mqttClient.on("connect", () => {
  console.log("Connected to MQTT broker");

  mqttClient.subscribe("ilm/master/metrics", (err) => {
    if (err) console.error("Failed to subscribe to ilm/master/metrics:", err.message);
    else console.log("Subscribed: ilm/master/metrics");
  });

  mqttClient.subscribe("ilm/plug/+/metrics", (err) => {
    if (err) console.error("Failed to subscribe to ilm/plug/+/metrics:", err.message);
    else console.log("Subscribed: ilm/plug/+/metrics");
  });

  mqttClient.subscribe("ilm/plug/+/state", (err) => {
    if (err) console.error("Failed to subscribe to ilm/plug/+/state:", err.message);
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
    const payload = JSON.parse(messageBuffer.toString());

    // ======================================================
    // MASTER METRICS
    // ======================================================
    if (topic === "ilm/master/metrics") {
      const {
        voltage_rms,
        frequency,
        event_code,
        event_name,
        H3_percent,
        H5_percent,
        H7_percent,
        H9_percent,
        H11_percent,
        H13_percent,
        harmonics_present,
        action_triggered,
        action_reason
      } = payload;

      if (
        typeof voltage_rms !== "number" ||
        typeof frequency !== "number" ||
        typeof event_code !== "number" ||
        typeof event_name !== "string"
      ) {
        console.log("Invalid master payload:", payload);
        return;
      }

      const prev = db.prepare(`
        SELECT event_code, event_name
        FROM master_metrics
        WHERE id=1
      `).get();

      db.prepare(`
        INSERT INTO master_metrics (
          id, voltage_rms, frequency, event_code, event_name,
          H3_percent, H5_percent, H7_percent, H9_percent, H11_percent, H13_percent,
          harmonics_present, action_triggered, action_reason, updated_at
        )
        VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          voltage_rms = excluded.voltage_rms,
          frequency = excluded.frequency,
          event_code = excluded.event_code,
          event_name = excluded.event_name,
          H3_percent = excluded.H3_percent,
          H5_percent = excluded.H5_percent,
          H7_percent = excluded.H7_percent,
          H9_percent = excluded.H9_percent,
          H11_percent = excluded.H11_percent,
          H13_percent = excluded.H13_percent,
          harmonics_present = excluded.harmonics_present,
          action_triggered = excluded.action_triggered,
          action_reason = excluded.action_reason,
          updated_at = excluded.updated_at
      `).run(
        voltage_rms,
        frequency,
        event_code,
        event_name,
        H3_percent ?? 0,
        H5_percent ?? 0,
        H7_percent ?? 0,
        H9_percent ?? 0,
        H11_percent ?? 0,
        H13_percent ?? 0,
        harmonics_present ? 1 : 0,
        action_triggered ? 1 : 0,
        action_reason ?? "",
        new Date().toISOString()
      );

      // optional PQ event logging when event changes and not NORMAL/UNKNOWN
      if (
        prev &&
        prev.event_code !== event_code &&
        event_name !== "NORMAL" &&
        event_name !== "UNKNOWN"
      ) {
        const severity =
          event_name.includes("INTERRUPT")
            ? "high"
            : event_name.includes("SAG") || event_name.includes("SWELL")
            ? "medium"
            : "low";

        db.prepare(`
          INSERT INTO pq_events(device_id, event_type, occurred_at, frequency, voltage_value, severity)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(
          "master",
          event_name,
          new Date().toISOString(),
          frequency,
          voltage_rms,
          severity
        );
      }

      io.emit("master_metrics", {
        voltage_rms,
        frequency,
        event_code,
        event_name,
        H3_percent: H3_percent ?? 0,
        H5_percent: H5_percent ?? 0,
        H7_percent: H7_percent ?? 0,
        H9_percent: H9_percent ?? 0,
        H11_percent: H11_percent ?? 0,
        H13_percent: H13_percent ?? 0,
        harmonics_present: !!harmonics_present,
        action_triggered: !!action_triggered,
        action_reason: action_reason ?? ""
      });

      console.log("Master metrics updated:", payload);
      return;
    }

    // ======================================================
    // PLUG METRICS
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

      const master = db.prepare(`
        SELECT
          voltage_rms, frequency, event_code, event_name,
          H3_percent, H5_percent, H7_percent, H9_percent, H11_percent, H13_percent,
          harmonics_present, action_triggered, action_reason
        FROM master_metrics
        WHERE id=1
      `).get();

      io.to(device_id).emit("metrics", {
        device_id,
        voltage_rms: master?.voltage_rms ?? null,
        frequency: master?.frequency ?? null,
        event_code: master?.event_code ?? null,
        event_name: master?.event_name ?? null,
        H3_percent: master?.H3_percent ?? 0,
        H5_percent: master?.H5_percent ?? 0,
        H7_percent: master?.H7_percent ?? 0,
        H9_percent: master?.H9_percent ?? 0,
        H11_percent: master?.H11_percent ?? 0,
        H13_percent: master?.H13_percent ?? 0,
        harmonics_present: !!master?.harmonics_present,
        action_triggered: !!master?.action_triggered,
        action_reason: master?.action_reason ?? "",
        current_rms,
        active_power,
        power_factor,
      });

      console.log(`Plug metrics updated for ${device_id}:`, payload);
      return;
    }

    // ======================================================
    // PLUG STATE FEEDBACK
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

// Latest merged metrics for one device
app.get("/api/metrics/:deviceId", (req, res) => {
  const { deviceId } = req.params;

  const master = db.prepare(`
    SELECT
      voltage_rms, frequency, event_code, event_name,
      H3_percent, H5_percent, H7_percent, H9_percent, H11_percent, H13_percent,
      harmonics_present, action_triggered, action_reason, updated_at
    FROM master_metrics
    WHERE id=1
  `).get();

  const plug = db.prepare(`
    SELECT device_id, current_rms, active_power, power_factor, updated_at
    FROM latest_metrics
    WHERE device_id=?
  `).get(deviceId);

  res.json({
    device_id: deviceId,
    voltage_rms: master?.voltage_rms ?? null,
    frequency: master?.frequency ?? null,
    event_code: master?.event_code ?? null,
    event_name: master?.event_name ?? null,
    H3_percent: master?.H3_percent ?? 0,
    H5_percent: master?.H5_percent ?? 0,
    H7_percent: master?.H7_percent ?? 0,
    H9_percent: master?.H9_percent ?? 0,
    H11_percent: master?.H11_percent ?? 0,
    H13_percent: master?.H13_percent ?? 0,
    harmonics_present: !!master?.harmonics_present,
    action_triggered: !!master?.action_triggered,
    action_reason: master?.action_reason ?? "",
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

// Reports list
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

// Download report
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
// DEVICE STATE
// ======================================================
app.get("/api/state/:deviceId", (req, res) => {
  const { deviceId } = req.params;

  const row = db
    .prepare("SELECT device_id, is_on, updated_at FROM device_state WHERE device_id=?")
    .get(deviceId);

  res.json(row || { device_id: deviceId, is_on: 1 });
});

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
// START
// ======================================================
const PORT = 5000;
server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
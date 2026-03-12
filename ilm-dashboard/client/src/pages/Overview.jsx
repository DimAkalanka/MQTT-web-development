import React, { useEffect, useState } from "react";
import { api } from "../api";
import { socket } from "../socket";

function formatValue(value, digits = 2) {
  if (value === null || value === undefined) return "--";
  if (typeof value !== "number") return value;
  return value.toFixed(digits);
}

function Card({ title, value, unit, children, className = "" }) {
  return (
    <div className={`card ${className}`}>
      <div className="cardTitle">{title}</div>

      {children ? (
        <div className="cardBody">{children}</div>
      ) : (
        <div className="cardValue">
          {value ?? "--"} {unit ? <span className="unit">{unit}</span> : null}
        </div>
      )}
    </div>
  );
}

function EventBadge({ eventName }) {
  const normalized = (eventName || "UNKNOWN").toUpperCase();

  let cls = "eventBadge normal";

  if (
    normalized.includes("SAG") ||
    normalized.includes("SWELL") ||
    normalized.includes("FLICKER")
  ) {
    cls = "eventBadge warn";
  }

  if (normalized.includes("INTERRUPT")) {
    cls = "eventBadge danger";
  }

  return <span className={cls}>{eventName || "UNKNOWN"}</span>;
}

export default function Overview({ deviceId }) {
  const [m, setM] = useState(null);

  useEffect(() => {
    if (!deviceId) return;

    api.get(`/api/metrics/${deviceId}`).then((res) => setM(res.data));

    socket.emit("subscribe", deviceId);

    const handleMetrics = (data) => setM(data);

    socket.on("metrics", handleMetrics);

    return () => {
      socket.off("metrics", handleMetrics);
      socket.emit("unsubscribe", deviceId);
    };
  }, [deviceId]);

  return (
    <div>
      <h1>Overview</h1>

      <div className="grid">
        <Card title="Current RMS" value={formatValue(m?.current_rms, 3)} unit="A" />
        <Card title="Voltage RMS" value={formatValue(m?.voltage_rms, 2)} unit="V" />
        <Card title="Active Power" value={formatValue(m?.active_power, 2)} unit="W" />
        <Card title="Frequency" value={formatValue(m?.frequency, 2)} unit="Hz" />
        <Card title="Power Factor" value={formatValue(m?.power_factor, 3)} unit="" />

        <Card title="PQ Event">
          <div className="eventCardWrap">
            <EventBadge eventName={m?.event_name || "UNKNOWN"} />
          </div>
        </Card>

        <Card title="Harmonics (%)" className="harmonicsCard">
          <div className="harmonicsList">
            <div className="harmonicRow">
              <span className="harmonicLabel">H3     -    </span>
              <span className="harmonicValue">{formatValue(m?.H3_percent, 2)}%</span>
            </div>
            <div className="harmonicRow">
              <span className="harmonicLabel">H5     -    </span>
              <span className="harmonicValue">{formatValue(m?.H5_percent, 2)}%</span>
            </div>
            <div className="harmonicRow">
              <span className="harmonicLabel">H7     -    </span>
              <span className="harmonicValue">{formatValue(m?.H7_percent, 2)}%</span>
            </div>
            <div className="harmonicRow">
              <span className="harmonicLabel">H9     -    </span>
              <span className="harmonicValue">{formatValue(m?.H9_percent, 2)}%</span>
            </div>
            <div className="harmonicRow">
              <span className="harmonicLabel">H11  -    </span>
              <span className="harmonicValue">{formatValue(m?.H11_percent, 2)}%</span>
            </div>
            <div className="harmonicRow">
              <span className="harmonicLabel">H13  -    </span>
              <span className="harmonicValue">{formatValue(m?.H13_percent, 2)}%</span>
            </div>
          </div>
        </Card>
      </div>
    </div>
  );
}
/** Shared presentation helpers: labels, tones and time formatting. */

import type {
  ControllerResponse,
  ControllerStatus,
  Mode,
  Phase,
  SignalMap,
  SignalState,
  TelemetryEventType,
  VehicleType,
} from "./types";
import type { BadgeTone } from "./ui";

export const MODE_TONE: Record<Mode, BadgeTone> = {
  AUTOMATIC: "green",
  MANUAL: "sky",
  EMERGENCY: "red",
  DEGRADED: "yellow",
};

export const CONTROLLER_TONE: Record<ControllerStatus, BadgeTone> = {
  ONLINE: "green",
  DEGRADED: "yellow",
  OFFLINE: "red",
};

export const MODE_LABEL: Record<Mode, string> = {
  AUTOMATIC: "Automatic",
  MANUAL: "Manual",
  EMERGENCY: "Emergency",
  DEGRADED: "Degraded",
};

export const CONTROLLER_LABEL: Record<ControllerStatus, string> = {
  ONLINE: "Online",
  DEGRADED: "Degraded",
  OFFLINE: "Offline",
};

export const PHASE_LABEL: Record<Phase, string> = {
  NS_GREEN: "NS green",
  EW_GREEN: "EW green",
  YELLOW: "Clearance · yellow",
  ALL_RED: "Clearance · all red",
};

export const SIGNAL_LABEL: Record<SignalState, string> = {
  GREEN: "Green",
  YELLOW: "Yellow",
  RED: "Red",
};

export const VEHICLE_LABEL: Record<VehicleType, string> = {
  EMERGENCY: "Emergency",
  TRUCK: "Truck",
  FORKLIFT: "Forklift",
  EMPLOYEE_VEHICLE: "Employee vehicle",
};

export const VEHICLE_DOT: Record<VehicleType, string> = {
  EMERGENCY: "bg-rose-400",
  TRUCK: "bg-amber-400",
  FORKLIFT: "bg-sky-400",
  EMPLOYEE_VEHICLE: "bg-slate-400",
};

export const TELEMETRY_EVENT_LABEL: Record<TelemetryEventType, string> = {
  VEHICLE_ARRIVED: "Vehicle arrived",
  VEHICLE_CLEARED: "Vehicle cleared",
};

export const CONTROLLER_RESPONSE_LABEL: Record<ControllerResponse, string> = {
  ACK: "Acknowledge",
  NACK: "Reject (NACK)",
  OFFLINE: "Take offline",
  DELAYED: "Acknowledge late",
};

export const AUDIT_EVENT_LABEL: Record<string, string> = {
  QUEUE_UPDATED: "Queue updated",
  QUEUE_CLAMPED: "Queue clamped",
  STALE_EVENT_IGNORED: "Stale event ignored",
  MODE_CHANGED: "Mode changed",
  PHASE_CHANGED: "Phase changed",
  SIGNALS_UPDATED: "Signals updated",
  TIMER_SCHEDULED: "Timer scheduled",
  CLEARANCE_RETARGETED: "Clearance retargeted",
  MANUAL_OVERRIDE_GRANTED: "Manual override granted",
  MANUAL_OVERRIDE_REJECTED: "Manual override rejected",
  MANUAL_OVERRIDE_EXPIRED: "Manual override expired",
  AUTOMATIC_RESUMED: "Automatic resumed",
  EMERGENCY_PREEMPTED: "Emergency preempted",
  CONTROLLER_ACKED: "Controller acked",
  CONTROLLER_DELAYED: "Controller delayed",
  DEGRADED: "Junction degraded",
};

/** "OUT_OF_ORDER_SEQUENCE" -> "Out of order sequence". */
export function humanizeToken(value: string): string {
  const text = value
    .replace(/[_-]+/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .trim()
    .toLowerCase();
  return text.length === 0 ? value : text.charAt(0).toUpperCase() + text.slice(1);
}

export function auditEventLabel(type: string): string {
  return AUDIT_EVENT_LABEL[type] ?? humanizeToken(type);
}

export function controllerResponseLabel(response: ControllerResponse): string {
  return CONTROLLER_RESPONSE_LABEL[response];
}

export function formatSignalMap(signals: SignalMap): string {
  return `NS ${SIGNAL_LABEL[signals.NS]} · EW ${SIGNAL_LABEL[signals.EW]}`;
}

function formatDuration(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  if (safe < 10_000) return `${(safe / 1000).toFixed(1)}s`;
  if (safe < 60_000) return `${Math.round(safe / 1000)}s`;

  const minutes = Math.floor(safe / 60_000);
  const seconds = Math.round((safe % 60_000) / 1000);
  return `${minutes}m ${seconds.toString().padStart(2, "0")}s`;
}

/** "in 3.2s" / "1.4s ago" for an ISO deadline; em dash when absent. */
export function formatRelative(
  iso: string | null,
  now: number | null,
): string {
  if (!iso) return "—";
  const target = Date.parse(iso);
  if (Number.isNaN(target)) return "—";
  if (now === null) return "…";

  const diff = target - now;
  return diff >= 0 ? `in ${formatDuration(diff)}` : `${formatDuration(-diff)} ago`;
}

/** Waiting time for an ISO arrival timestamp. */
export function formatWait(iso: string | null, now: number | null): string {
  if (!iso || now === null) return "—";
  const target = Date.parse(iso);
  if (Number.isNaN(target)) return "—";
  return formatDuration(Math.max(0, now - target));
}

export function formatClock(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function formatTimestamp(ms: number): string {
  return new Date(ms).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function signalSummary(signals: SignalMap): string {
  return `NS ${signals.NS} · EW ${signals.EW}`;
}

// ---------------------------------------------------------------------------
// Audit detail formatting
// ---------------------------------------------------------------------------

const DETAIL_LABELS: Record<string, string> = {
  eventId: "Event ID",
  eventType: "Event",
  vehicleType: "Vehicle",
  direction: "Direction",
  sequenceNo: "Sequence",
  lastSequenceNo: "Last sequence",
  previousCount: "Previous count",
  desiredSignals: "Desired",
  actualSignals: "Actual",
  transitionEndsAtMs: "Ends at",
  pendingAckDeadlineMs: "ACK deadline",
  oldestArrivalMs: "Oldest arrival",
  manualOverrideExpiresAtMs: "Override expires",
  requestedBy: "Requested by",
  controllerStatus: "Controller",
  previousMode: "Previous mode",
  nextMode: "Next mode",
  fromMode: "Previous mode",
  fireAtMs: "Fires at",
  expiresAtMs: "Expires",
  targetPhase: "Target phase",
};

function detailKeyLabel(key: string): string {
  if (DETAIL_LABELS[key]) return DETAIL_LABELS[key];
  const spaced = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

const ENUM_LABEL_LOOKUP: ReadonlyArray<Record<string, string>> = [
  MODE_LABEL,
  PHASE_LABEL,
  VEHICLE_LABEL,
  SIGNAL_LABEL,
  TELEMETRY_EVENT_LABEL,
  CONTROLLER_RESPONSE_LABEL,
  CONTROLLER_LABEL,
];

function isSignalMap(value: unknown): value is SignalMap {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    (record.NS === "GREEN" ||
      record.NS === "YELLOW" ||
      record.NS === "RED") &&
    (record.EW === "GREEN" || record.EW === "YELLOW" || record.EW === "RED")
  );
}

function formatEnum(value: string): string {
  if (value === "NS" || value === "EW") return value;
  for (const map of ENUM_LABEL_LOOKUP) {
    if (map[value]) return map[value];
  }
  return humanizeToken(value);
}

function formatDetailValue(key: string, value: unknown): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "number") {
    if (key.endsWith("Ms") && value > 100_000_000_000) {
      return formatClock(new Date(value).toISOString());
    }
    return Number.isInteger(value) ? String(value) : String(value);
  }
  if (typeof value === "string") return formatEnum(value);
  if (Array.isArray(value)) {
    return value.map((item) => formatDetailValue(key, item)).join(" · ");
  }
  if (isSignalMap(value)) return formatSignalMap(value);
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

export interface DetailEntry {
  key: string;
  label: string;
  value: string;
}

/** Ordered key-value chips for the audit table, raw payload untouched. */
export function formatDetailEntries(
  details: Record<string, unknown>,
): DetailEntry[] {
  return Object.entries(details).map(([key, value]) => ({
    key,
    label: detailKeyLabel(key),
    value: formatDetailValue(key, value),
  }));
}

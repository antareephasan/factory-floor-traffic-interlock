/**
 * Client-side view models mirroring the REST serialization in
 * `src/app/api/_lib/views.ts`. These types are UI-only; the console never
 * imports server modules and never writes signal state directly.
 */

export const DIRECTIONS = ["NS", "EW"] as const;
export type Direction = (typeof DIRECTIONS)[number];

export const VEHICLE_TYPES = [
  "EMERGENCY",
  "TRUCK",
  "FORKLIFT",
  "EMPLOYEE_VEHICLE",
] as const;
export type VehicleType = (typeof VEHICLE_TYPES)[number];

export const SIGNAL_STATES = ["GREEN", "YELLOW", "RED"] as const;
export type SignalState = (typeof SIGNAL_STATES)[number];
export type SignalMap = Record<Direction, SignalState>;

export const MODES = ["AUTOMATIC", "MANUAL", "EMERGENCY", "DEGRADED"] as const;
export type Mode = (typeof MODES)[number];

export const CONTROLLER_STATUSES = ["ONLINE", "OFFLINE", "DEGRADED"] as const;
export type ControllerStatus = (typeof CONTROLLER_STATUSES)[number];

export const PHASES = ["NS_GREEN", "EW_GREEN", "YELLOW", "ALL_RED"] as const;
export type Phase = (typeof PHASES)[number];

export const TELEMETRY_EVENT_TYPES = [
  "VEHICLE_ARRIVED",
  "VEHICLE_CLEARED",
] as const;
export type TelemetryEventType = (typeof TELEMETRY_EVENT_TYPES)[number];

export const CONTROLLER_RESPONSES = [
  "ACK",
  "NACK",
  "OFFLINE",
  "DELAYED",
] as const;
export type ControllerResponse = (typeof CONTROLLER_RESPONSES)[number];

/** Mirrors the domain audit event union, for the history filter dropdown. */
export const AUDIT_EVENT_TYPES = [
  "QUEUE_UPDATED",
  "QUEUE_CLAMPED",
  "STALE_EVENT_IGNORED",
  "MODE_CHANGED",
  "PHASE_CHANGED",
  "SIGNALS_UPDATED",
  "TIMER_SCHEDULED",
  "CLEARANCE_RETARGETED",
  "MANUAL_OVERRIDE_GRANTED",
  "MANUAL_OVERRIDE_REJECTED",
  "MANUAL_OVERRIDE_EXPIRED",
  "AUTOMATIC_RESUMED",
  "EMERGENCY_PREEMPTED",
  "CONTROLLER_ACKED",
  "CONTROLLER_DELAYED",
  "DEGRADED",
] as const;

/** Stable labels for in-flight actions, shared by the console and its panels. */
export const ACTION_LABELS = {
  telemetry: "Telemetry event",
  manual: "Manual green request",
  returnToAutomatic: "Return to auto",
  emergency: "Emergency preemption",
  controller: "Controller response",
  stress: "Concurrent stress test",
  createJunction: "Create junction",
  refresh: "Refresh",
} as const;

// ---------------------------------------------------------------------------
// API views
// ---------------------------------------------------------------------------
export interface QueueEntryView {
  direction: Direction;
  vehicle_type: VehicleType;
  count: number;
  oldest_arrival_at: string | null;
}

export interface JunctionView {
  id: string;
  name: string;
  mode: Mode;
  controller_status: ControllerStatus;
  current_phase: Phase;
  target_phase: Phase | null;
  desired_signals: SignalMap;
  actual_signals: SignalMap;
  transition_ends_at: string | null;
  manual_override: {
    direction: Direction | null;
    expires_at: string | null;
  };
  pending_ack_deadline_at: string | null;
  last_sequence_no: number;
  queues: QueueEntryView[];
  queue_totals: Record<Direction, number>;
  timings: Partial<Record<string, number>>;
  created_at: string;
  updated_at: string;
}

export interface AuditEntryView {
  event_type: string;
  at: string;
  direction: Direction | null;
  details: Record<string, unknown>;
}

export interface AuditLogView {
  id: number;
  junction_id: string;
  event_type: string;
  mode: Mode | null;
  direction: Direction | null;
  details: Record<string, unknown>;
  created_at: string;
}

export type MqttConnectionStatus =
  | "disabled"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "offline";

/** Mirrors GET /api/transport. Broker credentials are never included. */
export interface TransportStatus {
  rest: { active: boolean };
  mqtt: {
    enabled: boolean;
    status: MqttConnectionStatus;
    broker: string | null;
    topic_prefix: string | null;
  };
}

export interface HistoryFilters {
  event_type?: string;
  direction?: Direction;
  mode?: Mode;
  limit?: number;
  offset?: number;
}

export interface JunctionListResponse {
  junctions: JunctionView[];
  count: number;
}

export interface JunctionResponse {
  junction: JunctionView;
}

export interface HistoryResponse {
  junction_id: string;
  filters: Record<string, unknown>;
  count: number;
  logs: AuditLogView[];
}

export interface TelemetryResponse {
  status: "APPLIED" | "DUPLICATE" | "STALE_IGNORED";
  event_id: string;
  junction_id: string;
  junction: JunctionView;
  audit: AuditEntryView[];
}

export interface CommandResponse {
  status: "APPLIED" | "NO_CHANGE";
  command_type: string;
  junction: JunctionView;
  audit: AuditEntryView[];
}

export interface ControllerResponseResult {
  status: "APPLIED" | "SCHEDULED";
  response: ControllerResponse;
  junction_id: string;
  applies_at: string | null;
  junction: JunctionView;
}

// ---------------------------------------------------------------------------
// Request bodies (snake_case, matching the REST API)
// ---------------------------------------------------------------------------
export interface TelemetryRequest {
  event_type: TelemetryEventType;
  event_id: string;
  junction_id: string;
  vehicle_id: string;
  vehicle_type: VehicleType;
  direction: Direction;
  sequence_no: number;
  timestamp: string;
}

export type CommandRequest =
  | {
      command_type: "MANUAL_GREEN_REQUEST";
      direction: Direction;
      duration_ms?: number;
      requested_by?: string;
    }
  | { command_type: "RETURN_TO_AUTOMATIC" }
  | { command_type: "EMERGENCY"; direction: Direction; reason?: string };

export interface ControllerRequest {
  junction_id: string;
  response: ControllerResponse;
  actual_signals?: SignalMap;
  delay_ms?: number;
  reason?: string;
}

export interface CreateJunctionRequest {
  id: string;
  name: string;
}

// ---------------------------------------------------------------------------
// Console-only result types
// ---------------------------------------------------------------------------
export interface StressSummary {
  total: number;
  accepted: number;
  rejected: number;
  details: string[];
  invariant: "OK" | "VIOLATION";
  finalSignals: SignalMap | null;
}

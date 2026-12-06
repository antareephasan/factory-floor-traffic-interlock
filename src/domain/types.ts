/**
 * Pure domain types and constants for the Factory Floor Traffic & Bay Interlock.
 *
 * Architecture rule: this module (and everything in src/domain) must never
 * import next, react, pg, browser APIs, or use ambient clocks/timers. All
 * time-dependent functions take `nowMs` explicitly.
 */

// ---------------------------------------------------------------------------
// Directions
// ---------------------------------------------------------------------------
export const DIRECTIONS = ["NS", "EW"] as const;
export type Direction = (typeof DIRECTIONS)[number];

/** The direction served by a green phase. */
export function isDirection(value: unknown): value is Direction {
  return value === "NS" || value === "EW";
}

// ---------------------------------------------------------------------------
// Vehicle types (highest to lowest priority)
// ---------------------------------------------------------------------------
export const VEHICLE_TYPES = [
  "EMERGENCY",
  "TRUCK",
  "FORKLIFT",
  "EMPLOYEE_VEHICLE",
] as const;
export type VehicleType = (typeof VEHICLE_TYPES)[number];

/** Highest-priority first. */
export const VEHICLE_PRIORITY_ORDER: readonly VehicleType[] = VEHICLE_TYPES;

/**
 * Priority weights used by the deterministic scheduler.
 * EMERGENCY > TRUCK > FORKLIFT > EMPLOYEE_VEHICLE.
 */
export const VEHICLE_PRIORITY_WEIGHTS: Readonly<Record<VehicleType, number>> =
  Object.freeze({
    EMERGENCY: 1000,
    TRUCK: 300,
    FORKLIFT: 100,
    EMPLOYEE_VEHICLE: 10,
  });

// ---------------------------------------------------------------------------
// Operating modes & controller status
// ---------------------------------------------------------------------------
export const MODES = ["AUTOMATIC", "MANUAL", "EMERGENCY", "DEGRADED"] as const;
export type Mode = (typeof MODES)[number];

export const CONTROLLER_STATUSES = ["ONLINE", "OFFLINE", "DEGRADED"] as const;
export type ControllerStatus = (typeof CONTROLLER_STATUSES)[number];

// ---------------------------------------------------------------------------
// Signals & phases
// ---------------------------------------------------------------------------
export const SIGNAL_STATES = ["GREEN", "YELLOW", "RED"] as const;
export type SignalState = (typeof SIGNAL_STATES)[number];
export type SignalMap = Record<Direction, SignalState>;

export const ALL_RED_SIGNALS: Readonly<SignalMap> = Object.freeze({
  NS: "RED",
  EW: "RED",
});

/**
 * Logical phase of a junction. Clearance is modeled as a single YELLOW phase
 * whose outgoing direction is derived from `targetPhase`.
 */
export const PHASES = ["NS_GREEN", "EW_GREEN", "YELLOW", "ALL_RED"] as const;
export type Phase = (typeof PHASES)[number];
export type GreenPhase = "NS_GREEN" | "EW_GREEN";

export const GREEN_PHASE_BY_DIRECTION: Readonly<Record<Direction, GreenPhase>> =
  Object.freeze({
    NS: "NS_GREEN",
    EW: "EW_GREEN",
  });

export function isGreenPhase(phase: Phase): phase is GreenPhase {
  return phase === "NS_GREEN" || phase === "EW_GREEN";
}

/** Direction currently served by a phase, or null for YELLOW / ALL_RED. */
export function phaseDirection(phase: Phase): Direction | null {
  if (phase === "NS_GREEN") return "NS";
  if (phase === "EW_GREEN") return "EW";
  return null;
}

export function phaseServesDirection(
  phase: Phase,
  direction: Direction,
): boolean {
  return phaseDirection(phase) === direction;
}

/**
 * Signals implied by a phase. For YELLOW the outgoing (still green) direction
 * is the one that is *not* the target direction.
 */
export function signalsForPhase(
  phase: Phase,
  targetPhase: Phase | null = null,
): SignalMap {
  switch (phase) {
    case "NS_GREEN":
      return { NS: "GREEN", EW: "RED" };
    case "EW_GREEN":
      return { NS: "RED", EW: "GREEN" };
    case "ALL_RED":
      return { NS: "RED", EW: "RED" };
    case "YELLOW":
      if (targetPhase === "NS_GREEN") return { NS: "RED", EW: "YELLOW" };
      if (targetPhase === "EW_GREEN") return { NS: "YELLOW", EW: "RED" };
      // Without a known target, no direction may be shown yellow.
      return { NS: "RED", EW: "RED" };
  }
}

/** Both directions RED. */
export function allRedSignals(): SignalMap {
  return { NS: "RED", EW: "RED" };
}

// ---------------------------------------------------------------------------
// Queue state
// ---------------------------------------------------------------------------
export interface QueueEntry {
  direction: Direction;
  vehicleType: VehicleType;
  /** Always >= 0; clamped by the engine. */
  count: number;
  /** Processing time (ms epoch) of the oldest counted vehicle, if any. */
  oldestArrivalMs: number | null;
}

/** One empty queue per (direction, vehicle type). */
export function createEmptyQueues(): QueueEntry[] {
  return DIRECTIONS.flatMap((direction) =>
    VEHICLE_TYPES.map(
      (vehicleType): QueueEntry => ({
        direction,
        vehicleType,
        count: 0,
        oldestArrivalMs: null,
      }),
    ),
  );
}

export function findQueueEntry(
  queues: readonly QueueEntry[],
  direction: Direction,
  vehicleType: VehicleType,
): QueueEntry | undefined {
  return queues.find(
    (entry) =>
      entry.direction === direction && entry.vehicleType === vehicleType,
  );
}

// ---------------------------------------------------------------------------
// Junction snapshot
// ---------------------------------------------------------------------------
export interface JunctionState {
  junctionId: string;
  mode: Mode;
  controllerStatus: ControllerStatus;
  desiredSignals: SignalMap;
  actualSignals: SignalMap;
  currentPhase: Phase;
  /** Green phase being cleared toward (YELLOW / ALL_RED), else null. */
  targetPhase: Phase | null;
  /** Deadline of the active clearance step, else null. */
  transitionEndsAtMs: number | null;
  manualOverrideDirection: Direction | null;
  manualOverrideExpiresAtMs: number | null;
  /** Highest telemetry sequence_no applied so far. */
  lastSequenceNo: number;
  queues: QueueEntry[];
  /** Deadline for the controller to acknowledge the latest desired signals. */
  pendingAckDeadlineMs: number | null;
}

// ---------------------------------------------------------------------------
// Inputs: telemetry events
// ---------------------------------------------------------------------------
export type TelemetryEventType = "VEHICLE_ARRIVED" | "VEHICLE_CLEARED";

export interface VehicleTelemetryEvent {
  type: TelemetryEventType;
  eventId: string;
  junctionId: string;
  vehicleId: string;
  vehicleType: VehicleType;
  direction: Direction;
  sequenceNo: number;
  timestampMs: number;
}

// ---------------------------------------------------------------------------
// Inputs: operator commands
// ---------------------------------------------------------------------------
export interface ManualGreenRequest {
  type: "MANUAL_GREEN_REQUEST";
  direction: Direction;
  /** Override lifetime; defaults to config.manualOverrideDefaultTtlMs. */
  durationMs?: number;
  requestedBy?: string;
}

export interface ReturnToAutomaticCommand {
  type: "RETURN_TO_AUTOMATIC";
}

export interface EmergencyCommand {
  type: "EMERGENCY";
  direction: Direction;
  reason?: string;
}

// ---------------------------------------------------------------------------
// Inputs: controller acknowledgements
// ---------------------------------------------------------------------------
export const CONTROLLER_RESPONSES = [
  "ACK",
  "NACK",
  "OFFLINE",
  "DELAYED",
] as const;
export type ControllerResponse = (typeof CONTROLLER_RESPONSES)[number];

export interface ControllerAckInput {
  type: "CONTROLLER_ACK";
  response: ControllerResponse;
  /** Signals the PLC reports as actually set; defaults to the ACKed desired set. */
  actualSignals?: SignalMap;
  reason?: string;
}

// ---------------------------------------------------------------------------
// Inputs: timers
// ---------------------------------------------------------------------------
export const TIMER_KINDS = [
  "CLEARANCE_PHASE",
  "MANUAL_OVERRIDE_EXPIRY",
  "ACK_TIMEOUT",
] as const;
export type TimerKind = (typeof TIMER_KINDS)[number];

export interface TimerElapsedInput {
  type: "TIMER_ELAPSED";
  timerKind: TimerKind;
}

/**
 * Explicit scheduling re-evaluation with no external side effect. Used by the
 * service layer on startup recovery, so a junction with queued demand is not
 * left dark until the next telemetry event arrives.
 */
export interface TickInput {
  type: "TICK";
}

export type EngineInput =
  | VehicleTelemetryEvent
  | ManualGreenRequest
  | ReturnToAutomaticCommand
  | EmergencyCommand
  | ControllerAckInput
  | TimerElapsedInput
  | TickInput;

// ---------------------------------------------------------------------------
// Timing configuration
// ---------------------------------------------------------------------------
export const YELLOW_DURATION_MS = 5000;
export const ALL_RED_DURATION_MS = 2000;
export const DEFAULT_ACK_TIMEOUT_MS = 2000;
export const DEFAULT_MANUAL_OVERRIDE_TTL_MS = 60_000;

export interface TimingConfig {
  yellowDurationMs: number;
  allRedDurationMs: number;
  /**
   * Multiplier applied to yellow/all-red durations for fast local testing
   * (e.g. 0.01 makes a 5000ms yellow last 50ms). Defaults to 1.
   */
  clearanceScale: number;
  /** How long the controller has to ACK before the junction degrades. */
  ackTimeoutMs: number;
  manualOverrideDefaultTtlMs: number;
}

export const DEFAULT_TIMING_CONFIG: Readonly<TimingConfig> = Object.freeze({
  yellowDurationMs: YELLOW_DURATION_MS,
  allRedDurationMs: ALL_RED_DURATION_MS,
  clearanceScale: 1,
  ackTimeoutMs: DEFAULT_ACK_TIMEOUT_MS,
  manualOverrideDefaultTtlMs: DEFAULT_MANUAL_OVERRIDE_TTL_MS,
});

export interface ResolvedTimings {
  yellowMs: number;
  allRedMs: number;
  ackTimeoutMs: number;
  manualOverrideDefaultTtlMs: number;
}

/**
 * Applies `clearanceScale` to the two safety-critical clearance durations.
 * ACK timeouts and manual TTLs are absolute (not scaled).
 */
export function resolveTiming(
  overrides: Partial<TimingConfig> = {},
): ResolvedTimings {
  const yellowDurationMs =
    overrides.yellowDurationMs ?? DEFAULT_TIMING_CONFIG.yellowDurationMs;
  const allRedDurationMs =
    overrides.allRedDurationMs ?? DEFAULT_TIMING_CONFIG.allRedDurationMs;
  const clearanceScale =
    overrides.clearanceScale ?? DEFAULT_TIMING_CONFIG.clearanceScale;
  const ackTimeoutMs =
    overrides.ackTimeoutMs ?? DEFAULT_TIMING_CONFIG.ackTimeoutMs;
  const manualOverrideDefaultTtlMs =
    overrides.manualOverrideDefaultTtlMs ??
    DEFAULT_TIMING_CONFIG.manualOverrideDefaultTtlMs;

  for (const [name, value] of Object.entries({
    yellowDurationMs,
    allRedDurationMs,
    ackTimeoutMs,
    manualOverrideDefaultTtlMs,
  })) {
    if (!Number.isFinite(value) || value < 0) {
      throw new RangeError(`${name} must be a finite, non-negative number`);
    }
  }
  if (!Number.isFinite(clearanceScale) || clearanceScale <= 0) {
    throw new RangeError("clearanceScale must be a finite number > 0");
  }

  return {
    yellowMs: Math.round(yellowDurationMs * clearanceScale),
    allRedMs: Math.round(allRedDurationMs * clearanceScale),
    ackTimeoutMs: Math.round(ackTimeoutMs),
    manualOverrideDefaultTtlMs: Math.round(manualOverrideDefaultTtlMs),
  };
}

// ---------------------------------------------------------------------------
// Audit events & engine results
// ---------------------------------------------------------------------------
export type AuditEventType =
  | "QUEUE_UPDATED"
  | "QUEUE_CLAMPED"
  | "STALE_EVENT_IGNORED"
  | "MODE_CHANGED"
  | "PHASE_CHANGED"
  | "SIGNALS_UPDATED"
  | "TIMER_SCHEDULED"
  | "CLEARANCE_RETARGETED"
  | "MANUAL_OVERRIDE_GRANTED"
  | "MANUAL_OVERRIDE_REJECTED"
  | "MANUAL_OVERRIDE_EXPIRED"
  | "AUTOMATIC_RESUMED"
  | "EMERGENCY_PREEMPTED"
  | "CONTROLLER_ACKED"
  | "CONTROLLER_DELAYED"
  | "DEGRADED";

export interface AuditEvent {
  type: AuditEventType;
  atMs: number;
  junctionId: string;
  details: Record<string, unknown>;
}

export interface ScheduledTimer {
  kind: TimerKind;
  fireAtMs: number;
}

export interface EngineResult {
  nextState: JunctionState;
  emittedAuditEvents: AuditEvent[];
  /** Earliest pending timer derived from the next state, for the service layer. */
  scheduledTimer: ScheduledTimer | null;
}

/**
 * Pure junction state machine and command/event arbitration.
 *
 * Every function takes the current state, an input, an explicit `nowMs` and an
 * optional timing config. Nothing here reads the wall clock, schedules real
 * timers, touches the database, or performs I/O.
 */

import {
  ALL_RED_SIGNALS,
  GREEN_PHASE_BY_DIRECTION,
  allRedSignals,
  createEmptyQueues,
  findQueueEntry,
  isDirection,
  isGreenPhase,
  phaseDirection,
  phaseServesDirection,
  resolveTiming,
  signalsForPhase,
  type AuditEvent,
  type AuditEventType,
  type ControllerAckInput,
  type ControllerStatus,
  type Direction,
  type EngineInput,
  type EngineResult,
  type GreenPhase,
  type JunctionState,
  type ManualGreenRequest,
  type QueueEntry,
  type ResolvedTimings,
  type ScheduledTimer,
  type SignalMap,
  type TimingConfig,
  type VehicleTelemetryEvent,
} from "./types";
import {
  detectSignalDivergence,
  evaluateControllerResponse,
  ackTimeoutViolation,
  validateNoConflictingGreens,
  type SafetyViolation,
} from "./invariants";
import { selectPhase } from "./scheduler";

// ---------------------------------------------------------------------------
// Initial state
// ---------------------------------------------------------------------------
export function createInitialJunctionState(junctionId: string): JunctionState {
  if (!junctionId.trim()) {
    throw new Error("junctionId must be a non-empty string");
  }

  return {
    junctionId,
    mode: "AUTOMATIC",
    controllerStatus: "ONLINE",
    desiredSignals: { ...ALL_RED_SIGNALS },
    actualSignals: { ...ALL_RED_SIGNALS },
    currentPhase: "ALL_RED",
    targetPhase: null,
    transitionEndsAtMs: null,
    manualOverrideDirection: null,
    manualOverrideExpiresAtMs: null,
    lastSequenceNo: 0,
    queues: createEmptyQueues(),
    pendingAckDeadlineMs: null,
  };
}

// ---------------------------------------------------------------------------
// Timer derivation
// ---------------------------------------------------------------------------
/** Earliest pending timer implied by the state, or null when idle. */
export function nextScheduledTimer(
  state: JunctionState,
): ScheduledTimer | null {
  const candidates: ScheduledTimer[] = [];

  if (state.transitionEndsAtMs !== null) {
    candidates.push({
      kind: "CLEARANCE_PHASE",
      fireAtMs: state.transitionEndsAtMs,
    });
  }
  if (state.pendingAckDeadlineMs !== null) {
    candidates.push({ kind: "ACK_TIMEOUT", fireAtMs: state.pendingAckDeadlineMs });
  }
  if (state.manualOverrideExpiresAtMs !== null) {
    candidates.push({
      kind: "MANUAL_OVERRIDE_EXPIRY",
      fireAtMs: state.manualOverrideExpiresAtMs,
    });
  }

  let earliest: ScheduledTimer | null = null;
  for (const candidate of candidates) {
    if (earliest === null || candidate.fireAtMs < earliest.fireAtMs) {
      earliest = candidate;
    }
  }
  return earliest;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------
function cloneState(state: JunctionState): JunctionState {
  return {
    ...state,
    desiredSignals: { ...state.desiredSignals },
    actualSignals: { ...state.actualSignals },
    queues: state.queues.map((entry) => ({ ...entry })),
  };
}

function pushAudit(
  audits: AuditEvent[],
  state: JunctionState,
  type: AuditEventType,
  atMs: number,
  details: Record<string, unknown> = {},
): void {
  audits.push({ type, atMs, junctionId: state.junctionId, details });
}

function scheduleAck(
  state: JunctionState,
  nowMs: number,
  timing: ResolvedTimings,
): void {
  state.pendingAckDeadlineMs =
    state.controllerStatus === "ONLINE" ? nowMs + timing.ackTimeoutMs : null;
}

/** Finds or creates the queue entry for (direction, vehicleType). */
function ensureQueueEntry(
  state: JunctionState,
  direction: Direction,
  vehicleType: QueueEntry["vehicleType"],
): QueueEntry {
  const existing = findQueueEntry(state.queues, direction, vehicleType);
  if (existing) return existing;

  const created: QueueEntry = {
    direction,
    vehicleType,
    count: 0,
    oldestArrivalMs: null,
  };
  state.queues.push(created);
  return created;
}

function arriveAtGreen(
  state: JunctionState,
  phase: GreenPhase,
  nowMs: number,
  timing: ResolvedTimings,
  audits: AuditEvent[],
  cause: string,
): void {
  const from = state.currentPhase;

  state.currentPhase = phase;
  state.targetPhase = null;
  state.transitionEndsAtMs = null;
  state.desiredSignals = signalsForPhase(phase);
  scheduleAck(state, nowMs, timing);

  pushAudit(audits, state, "PHASE_CHANGED", nowMs, {
    from,
    to: phase,
    targetPhase: null,
    cause,
  });
  pushAudit(audits, state, "SIGNALS_UPDATED", nowMs, {
    desiredSignals: state.desiredSignals,
    cause,
  });
}

/**
 * Starts (or retargets) the mandatory clearance sequence toward `direction`.
 * Never jumps GREEN -> GREEN: an active green first becomes YELLOW, then
 * ALL_RED, then the target green. From an idle ALL_RED, going straight to
 * GREEN is the legal final step of the sequence.
 */
function beginClearance(
  state: JunctionState,
  targetDirection: Direction,
  nowMs: number,
  timing: ResolvedTimings,
  audits: AuditEvent[],
  cause: string,
): void {
  const targetPhase = GREEN_PHASE_BY_DIRECTION[targetDirection];

  // Already serving this direction: no transition, keep existing deadlines.
  if (phaseServesDirection(state.currentPhase, targetDirection)) return;

  if (state.currentPhase === "ALL_RED") {
    state.targetPhase = targetPhase;
    if (state.transitionEndsAtMs === null) {
      arriveAtGreen(state, targetPhase, nowMs, timing, audits, cause);
    } else {
      pushAudit(audits, state, "CLEARANCE_RETARGETED", nowMs, {
        phase: "ALL_RED",
        targetPhase,
        cause,
      });
    }
    return;
  }

  if (state.currentPhase === "YELLOW") {
    state.targetPhase = targetPhase;
    if (state.transitionEndsAtMs === null) {
      state.transitionEndsAtMs = nowMs + timing.yellowMs;
      pushAudit(audits, state, "TIMER_SCHEDULED", nowMs, {
        kind: "CLEARANCE_PHASE",
        fireAtMs: state.transitionEndsAtMs,
        cause,
      });
    } else {
      pushAudit(audits, state, "CLEARANCE_RETARGETED", nowMs, {
        phase: "YELLOW",
        targetPhase,
        cause,
      });
    }
    return;
  }

  // An active green must step through yellow.
  const from = state.currentPhase;
  state.currentPhase = "YELLOW";
  state.targetPhase = targetPhase;
  state.desiredSignals = signalsForPhase("YELLOW", targetPhase);
  state.transitionEndsAtMs = nowMs + timing.yellowMs;
  scheduleAck(state, nowMs, timing);

  pushAudit(audits, state, "PHASE_CHANGED", nowMs, {
    from,
    to: "YELLOW",
    targetPhase,
    transitionEndsAtMs: state.transitionEndsAtMs,
    cause,
  });
  pushAudit(audits, state, "SIGNALS_UPDATED", nowMs, {
    desiredSignals: state.desiredSignals,
    cause,
  });
}

/** Completes the current clearance step when its deadline has passed. */
function completeClearanceStep(
  state: JunctionState,
  nowMs: number,
  timing: ResolvedTimings,
  audits: AuditEvent[],
): void {
  if (state.transitionEndsAtMs === null) return;
  // Early timer firing: leave the deadline in place and wait.
  if (nowMs < state.transitionEndsAtMs) return;

  if (state.currentPhase === "YELLOW") {
    if (state.targetPhase === null) return;

    state.currentPhase = "ALL_RED";
    state.desiredSignals = allRedSignals();
    state.transitionEndsAtMs = nowMs + timing.allRedMs;
    scheduleAck(state, nowMs, timing);

    pushAudit(audits, state, "PHASE_CHANGED", nowMs, {
      from: "YELLOW",
      to: "ALL_RED",
      targetPhase: state.targetPhase,
      transitionEndsAtMs: state.transitionEndsAtMs,
    });
    pushAudit(audits, state, "SIGNALS_UPDATED", nowMs, {
      desiredSignals: state.desiredSignals,
    });
    return;
  }

  if (
    state.currentPhase === "ALL_RED" &&
    state.targetPhase !== null &&
    isGreenPhase(state.targetPhase)
  ) {
    arriveAtGreen(
      state,
      state.targetPhase,
      nowMs,
      timing,
      audits,
      "CLEARANCE_COMPLETE",
    );
  }
}

/** Applies queue changes for telemetry, rejecting stale sequence numbers. */
function applyVehicleEvent(
  state: JunctionState,
  input: VehicleTelemetryEvent,
  nowMs: number,
  audits: AuditEvent[],
): void {
  if (input.sequenceNo <= state.lastSequenceNo) {
    pushAudit(audits, state, "STALE_EVENT_IGNORED", nowMs, {
      eventId: input.eventId,
      eventType: input.type,
      sequenceNo: input.sequenceNo,
      lastSequenceNo: state.lastSequenceNo,
      reason: "OUT_OF_ORDER_SEQUENCE",
    });
    return;
  }

  const entry = ensureQueueEntry(state, input.direction, input.vehicleType);

  if (input.type === "VEHICLE_ARRIVED") {
    entry.count += 1;
    if (entry.oldestArrivalMs === null) entry.oldestArrivalMs = nowMs;
  } else if (entry.count === 0) {
    // Clearing an empty queue: clamp at zero and note the anomaly.
    entry.count = 0;
    entry.oldestArrivalMs = null;
    pushAudit(audits, state, "QUEUE_CLAMPED", nowMs, {
      direction: input.direction,
      vehicleType: input.vehicleType,
      previousCount: 0,
      eventId: input.eventId,
    });
  } else {
    entry.count -= 1;
    if (entry.count === 0) entry.oldestArrivalMs = null;
  }

  state.lastSequenceNo = input.sequenceNo;

  pushAudit(audits, state, "QUEUE_UPDATED", nowMs, {
    direction: input.direction,
    vehicleType: input.vehicleType,
    delta: input.type === "VEHICLE_ARRIVED" ? 1 : -1,
    count: entry.count,
    oldestArrivalMs: entry.oldestArrivalMs,
    sequenceNo: input.sequenceNo,
    eventId: input.eventId,
  });
}

/**
 * Automatic scheduling: start a green from idle ALL_RED, or yield an active
 * green only when the waiting direction scores strictly higher.
 */
function evaluateAutomaticScheduling(
  state: JunctionState,
  nowMs: number,
  timing: ResolvedTimings,
  audits: AuditEvent[],
): void {
  if (state.mode !== "AUTOMATIC" || state.controllerStatus !== "ONLINE") return;

  // Transitions in flight are never interrupted here.
  if (
    state.currentPhase === "YELLOW" ||
    (state.currentPhase === "ALL_RED" && state.transitionEndsAtMs !== null)
  ) {
    return;
  }

  const activeDirection = phaseDirection(state.currentPhase);
  const decision = selectPhase(state, nowMs, activeDirection);
  if (decision.selectedDirection === null) return;

  if (state.currentPhase === "ALL_RED") {
    arriveAtGreen(
      state,
      GREEN_PHASE_BY_DIRECTION[decision.selectedDirection],
      nowMs,
      timing,
      audits,
      "AUTOMATIC_SCHEDULE",
    );
    return;
  }

  if (
    activeDirection !== null &&
    decision.selectedDirection !== activeDirection
  ) {
    beginClearance(
      state,
      decision.selectedDirection,
      nowMs,
      timing,
      audits,
      "AUTOMATIC_YIELD",
    );
  }
}

function expireManualOverride(
  state: JunctionState,
  nowMs: number,
  timing: ResolvedTimings,
  audits: AuditEvent[],
): void {
  const expiredDirection = state.manualOverrideDirection;
  state.mode = "AUTOMATIC";
  state.manualOverrideDirection = null;
  state.manualOverrideExpiresAtMs = null;

  pushAudit(audits, state, "MANUAL_OVERRIDE_EXPIRED", nowMs, {
    direction: expiredDirection,
    nextMode: "AUTOMATIC",
  });

  evaluateAutomaticScheduling(state, nowMs, timing, audits);
}

function handleManualGreenRequest(
  state: JunctionState,
  input: ManualGreenRequest,
  nowMs: number,
  timing: ResolvedTimings,
  audits: AuditEvent[],
): void {
  if (!isDirection(input.direction)) {
    pushAudit(audits, state, "MANUAL_OVERRIDE_REJECTED", nowMs, {
      reason: "INVALID_DIRECTION",
    });
    return;
  }
  if (state.mode === "EMERGENCY") {
    pushAudit(audits, state, "MANUAL_OVERRIDE_REJECTED", nowMs, {
      reason: "EMERGENCY_PREEMPTS_MANUAL",
      direction: input.direction,
    });
    return;
  }
  if (state.mode === "DEGRADED" || state.controllerStatus !== "ONLINE") {
    pushAudit(audits, state, "MANUAL_OVERRIDE_REJECTED", nowMs, {
      reason: "CONTROLLER_NOT_ONLINE",
      controllerStatus: state.controllerStatus,
    });
    return;
  }

  const ttlMs = Math.max(
    0,
    input.durationMs ?? timing.manualOverrideDefaultTtlMs,
  );

  state.mode = "MANUAL";
  state.manualOverrideDirection = input.direction;
  state.manualOverrideExpiresAtMs = nowMs + ttlMs;

  pushAudit(audits, state, "MANUAL_OVERRIDE_GRANTED", nowMs, {
    direction: input.direction,
    expiresAtMs: state.manualOverrideExpiresAtMs,
    requestedBy: input.requestedBy ?? null,
  });

  if (!phaseServesDirection(state.currentPhase, input.direction)) {
    beginClearance(
      state,
      input.direction,
      nowMs,
      timing,
      audits,
      "MANUAL_OVERRIDE",
    );
  }
}

function handleEmergency(
  state: JunctionState,
  direction: Direction,
  nowMs: number,
  timing: ResolvedTimings,
  audits: AuditEvent[],
  reason: string | undefined,
): void {
  const previousMode = state.mode;

  state.mode = "EMERGENCY";
  state.manualOverrideDirection = null;
  state.manualOverrideExpiresAtMs = null;

  pushAudit(audits, state, "MODE_CHANGED", nowMs, {
    from: previousMode,
    to: "EMERGENCY",
  });
  pushAudit(audits, state, "EMERGENCY_PREEMPTED", nowMs, {
    direction,
    previousMode,
    reason: reason ?? null,
  });

  if (phaseServesDirection(state.currentPhase, direction)) {
    // Already green in the emergency direction: drop any pending clearance.
    state.targetPhase = null;
    state.transitionEndsAtMs = null;
    return;
  }

  beginClearance(state, direction, nowMs, timing, audits, "EMERGENCY");
}

function handleReturnToAutomatic(
  state: JunctionState,
  nowMs: number,
  timing: ResolvedTimings,
  audits: AuditEvent[],
): void {
  if (state.controllerStatus !== "ONLINE") {
    pushAudit(audits, state, "MODE_CHANGED", nowMs, {
      reason: "RETURN_TO_AUTOMATIC_REJECTED",
      controllerStatus: state.controllerStatus,
      mode: state.mode,
    });
    return;
  }

  const previousMode = state.mode;
  state.mode = "AUTOMATIC";
  state.manualOverrideDirection = null;
  state.manualOverrideExpiresAtMs = null;

  pushAudit(audits, state, "AUTOMATIC_RESUMED", nowMs, {
    from: previousMode,
    to: "AUTOMATIC",
  });

  evaluateAutomaticScheduling(state, nowMs, timing, audits);
}

/** Fail safe: desired signals to ALL_RED and mode to DEGRADED. */
function degrade(
  state: JunctionState,
  controllerStatus: ControllerStatus,
  violations: readonly SafetyViolation[],
  nowMs: number,
  audits: AuditEvent[],
  reportedActual?: SignalMap,
): void {
  const previousMode = state.mode;

  state.mode = "DEGRADED";
  state.controllerStatus = controllerStatus;
  if (reportedActual) state.actualSignals = { ...reportedActual };
  state.desiredSignals = allRedSignals();
  state.currentPhase = "ALL_RED";
  state.targetPhase = null;
  state.transitionEndsAtMs = null;
  state.manualOverrideDirection = null;
  state.manualOverrideExpiresAtMs = null;
  state.pendingAckDeadlineMs = null;

  pushAudit(audits, state, "DEGRADED", nowMs, {
    fromMode: previousMode,
    controllerStatus,
    reasons: violations.map((violation) => violation.code),
    violations: violations.map((violation) => violation.message),
    desiredSignals: state.desiredSignals,
    actualSignals: state.actualSignals,
  });
}

function handleControllerAck(
  state: JunctionState,
  input: ControllerAckInput,
  nowMs: number,
  timing: ResolvedTimings,
  audits: AuditEvent[],
): void {
  switch (input.response) {
    case "ACK": {
      const reported = input.actualSignals
        ? { ...input.actualSignals }
        : { ...state.desiredSignals };

      state.actualSignals = reported;
      state.controllerStatus = "ONLINE";
      state.pendingAckDeadlineMs = null;

      const violations = [
        ...validateNoConflictingGreens(state.desiredSignals, "desiredSignals"),
        ...validateNoConflictingGreens(reported, "actualSignals"),
        ...detectSignalDivergence(state.desiredSignals, reported),
      ];

      if (violations.length > 0) {
        degrade(state, "DEGRADED", violations, nowMs, audits);
        return;
      }

      pushAudit(audits, state, "CONTROLLER_ACKED", nowMs, {
        actualSignals: reported,
        reason: input.reason ?? null,
      });
      return;
    }

    case "DELAYED": {
      state.pendingAckDeadlineMs = nowMs + timing.ackTimeoutMs;
      pushAudit(audits, state, "CONTROLLER_DELAYED", nowMs, {
        pendingAckDeadlineMs: state.pendingAckDeadlineMs,
        reason: input.reason ?? null,
      });
      return;
    }

    case "NACK":
    case "OFFLINE": {
      const violations = evaluateControllerResponse(input.response);
      degrade(
        state,
        input.response === "OFFLINE" ? "OFFLINE" : "DEGRADED",
        violations,
        nowMs,
        audits,
        input.actualSignals,
      );
      return;
    }
  }
}

function handleTimerElapsed(
  state: JunctionState,
  timerKind: "CLEARANCE_PHASE" | "MANUAL_OVERRIDE_EXPIRY" | "ACK_TIMEOUT",
  nowMs: number,
  timing: ResolvedTimings,
  audits: AuditEvent[],
): void {
  switch (timerKind) {
    case "CLEARANCE_PHASE":
      completeClearanceStep(state, nowMs, timing, audits);
      return;

    case "MANUAL_OVERRIDE_EXPIRY":
      if (
        state.mode === "MANUAL" &&
        state.manualOverrideExpiresAtMs !== null &&
        nowMs >= state.manualOverrideExpiresAtMs
      ) {
        expireManualOverride(state, nowMs, timing, audits);
      }
      return;

    case "ACK_TIMEOUT":
      if (state.pendingAckDeadlineMs === null) return;
      degrade(
        state,
        "DEGRADED",
        [ackTimeoutViolation()],
        nowMs,
        audits,
      );
      return;
  }
}

// ---------------------------------------------------------------------------
// Public state machine entry point
// ---------------------------------------------------------------------------
/**
 * Applies one input to a junction snapshot.
 *
 * The returned `scheduledTimer` is the earliest deadline the service layer
 * should schedule; it is null only when nothing is pending.
 */
export function processInput(
  state: JunctionState,
  input: EngineInput,
  nowMs: number,
  timing: Partial<TimingConfig> = {},
): EngineResult {
  if (!Number.isFinite(nowMs)) {
    throw new Error("nowMs must be a finite number");
  }

  const resolved = resolveTiming(timing);
  const working = cloneState(state);
  const audits: AuditEvent[] = [];

  // TTL expiration is evaluated before any command so a stale override can
  // never authorize a new action.
  if (
    working.mode === "MANUAL" &&
    working.manualOverrideExpiresAtMs !== null &&
    nowMs >= working.manualOverrideExpiresAtMs
  ) {
    expireManualOverride(working, nowMs, resolved, audits);
  }

  switch (input.type) {
    case "VEHICLE_ARRIVED":
    case "VEHICLE_CLEARED":
      applyVehicleEvent(working, input, nowMs, audits);
      evaluateAutomaticScheduling(working, nowMs, resolved, audits);
      break;

    case "MANUAL_GREEN_REQUEST":
      handleManualGreenRequest(working, input, nowMs, resolved, audits);
      break;

    case "RETURN_TO_AUTOMATIC":
      handleReturnToAutomatic(working, nowMs, resolved, audits);
      break;

    case "EMERGENCY":
      handleEmergency(
        working,
        input.direction,
        nowMs,
        resolved,
        audits,
        input.reason,
      );
      break;

    case "CONTROLLER_ACK":
      handleControllerAck(working, input, nowMs, resolved, audits);
      break;

    case "TIMER_ELAPSED":
      handleTimerElapsed(
        working,
        input.timerKind,
        nowMs,
        resolved,
        audits,
      );
      break;

    case "TICK":
      evaluateAutomaticScheduling(working, nowMs, resolved, audits);
      break;
  }

  return {
    nextState: working,
    emittedAuditEvents: audits,
    scheduledTimer: nextScheduledTimer(working),
  };
}

import assert from "node:assert/strict";
import test from "node:test";

import {
  createInitialJunctionState,
  processInput,
} from "./engine";
import {
  detectSignalDivergence,
  hasConflictingGreens,
  isValidPhaseTransition,
} from "./invariants";
import { selectPhase } from "./scheduler";
import {
  findQueueEntry,
  type Direction,
  type EngineInput,
  type JunctionState,
  type TimerElapsedInput,
  type VehicleTelemetryEvent,
  type VehicleType,
} from "./types";

const JUNCTION_ID = "junction-test";
const T0 = 1_700_000_000_000;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function arrived(
  direction: Direction,
  vehicleType: VehicleType,
  sequenceNo: number,
  atMs = T0,
): VehicleTelemetryEvent {
  return {
    type: "VEHICLE_ARRIVED",
    eventId: `arrived-${sequenceNo}`,
    junctionId: JUNCTION_ID,
    vehicleId: `vehicle-${sequenceNo}`,
    vehicleType,
    direction,
    sequenceNo,
    timestampMs: atMs,
  };
}

function cleared(
  direction: Direction,
  vehicleType: VehicleType,
  sequenceNo: number,
  atMs = T0,
): VehicleTelemetryEvent {
  return {
    type: "VEHICLE_CLEARED",
    eventId: `cleared-${sequenceNo}`,
    junctionId: JUNCTION_ID,
    vehicleId: `vehicle-${sequenceNo}`,
    vehicleType,
    direction,
    sequenceNo,
    timestampMs: atMs,
  };
}

function timer(timerKind: TimerElapsedInput["timerKind"]): TimerElapsedInput {
  return { type: "TIMER_ELAPSED", timerKind };
}

function manual(
  direction: Direction,
  durationMs?: number,
): EngineInput {
  return { type: "MANUAL_GREEN_REQUEST", direction, durationMs };
}

function queueCount(
  state: JunctionState,
  direction: Direction,
  vehicleType: VehicleType,
): number {
  const entry = findQueueEntry(state.queues, direction, vehicleType);
  assert.ok(entry, `missing queue entry ${direction}/${vehicleType}`);
  return entry.count;
}

function withQueue(
  state: JunctionState,
  direction: Direction,
  vehicleType: VehicleType,
  count: number,
  oldestArrivalMs: number | null,
): JunctionState {
  return {
    ...state,
    queues: state.queues.map((entry) =>
      entry.direction === direction && entry.vehicleType === vehicleType
        ? { ...entry, count, oldestArrivalMs }
        : entry,
    ),
  };
}

/** Fails if a snapshot ever asks for or reports two greens. */
function assertNoConflictingGreens(state: JunctionState): void {
  assert.equal(hasConflictingGreens(state.desiredSignals), false);
  assert.equal(hasConflictingGreens(state.actualSignals), false);
}

function auditTypes(result: ReturnType<typeof processInput>): string[] {
  return result.emittedAuditEvents.map((event) => event.type);
}

// ---------------------------------------------------------------------------
// Clearance sequence & conflicting greens
// ---------------------------------------------------------------------------
test("never allows conflicting greens and enforces GREEN -> YELLOW -> ALL_RED -> GREEN", () => {
  let state = createInitialJunctionState(JUNCTION_ID);

  const first = processInput(state, arrived("NS", "FORKLIFT", 1), T0);
  state = first.nextState;

  assert.equal(state.currentPhase, "NS_GREEN");
  assert.deepEqual(state.desiredSignals, { NS: "GREEN", EW: "RED" });
  assertNoConflictingGreens(state);

  const opposing = processInput(
    state,
    arrived("EW", "TRUCK", 2),
    T0 + 1000,
  );
  state = opposing.nextState;

  // Must not jump GREEN -> GREEN.
  assert.equal(state.currentPhase, "YELLOW");
  assert.equal(state.targetPhase, "EW_GREEN");
  assert.deepEqual(state.desiredSignals, { NS: "YELLOW", EW: "RED" });
  assert.equal(state.transitionEndsAtMs, T0 + 1000 + 5000, "yellow is 5000ms");
  assertNoConflictingGreens(state);
  assert.equal(isValidPhaseTransition("NS_GREEN", "EW_GREEN"), false);
  assert.equal(isValidPhaseTransition("NS_GREEN", "ALL_RED"), false);
  assert.equal(isValidPhaseTransition("NS_GREEN", "YELLOW"), true);

  state = processInput(state, timer("CLEARANCE_PHASE"), T0 + 6000).nextState;
  assert.equal(state.currentPhase, "ALL_RED");
  assert.deepEqual(state.desiredSignals, { NS: "RED", EW: "RED" });
  assert.equal(state.transitionEndsAtMs, T0 + 6000 + 2000, "all-red is 2000ms");
  assertNoConflictingGreens(state);

  state = processInput(state, timer("CLEARANCE_PHASE"), T0 + 8000).nextState;
  assert.equal(state.currentPhase, "EW_GREEN");
  assert.deepEqual(state.desiredSignals, { NS: "RED", EW: "GREEN" });
  assertNoConflictingGreens(state);
  assert.ok(
    auditTypes({ ...opposing, nextState: state }).includes("PHASE_CHANGED"),
  );
});

test("clearance ends early timers without skipping a step", () => {
  let state = createInitialJunctionState(JUNCTION_ID);
  state = processInput(state, arrived("NS", "FORKLIFT", 1), T0).nextState;
  state = processInput(state, arrived("EW", "TRUCK", 2), T0 + 1000).nextState;

  // Fire the timer before its deadline: state must stay in YELLOW.
  const early = processInput(state, timer("CLEARANCE_PHASE"), T0 + 2000);
  assert.equal(early.nextState.currentPhase, "YELLOW");
  assert.deepEqual(early.nextState.desiredSignals, {
    NS: "YELLOW",
    EW: "RED",
  });
});

test("clearance scale shortens yellow/all-red for fast testing", () => {
  let state = createInitialJunctionState(JUNCTION_ID);
  const config = { clearanceScale: 0.01 };

  state = processInput(state, arrived("NS", "FORKLIFT", 1), T0, config).nextState;
  state = processInput(state, arrived("EW", "TRUCK", 2), T0 + 1000, config).nextState;

  assert.equal(state.currentPhase, "YELLOW");
  assert.equal(state.transitionEndsAtMs, T0 + 1000 + 50);
});

// ---------------------------------------------------------------------------
// Queue clamping & sequence ordering
// ---------------------------------------------------------------------------
test("clamps queue counts at zero and ignores out-of-order sequence numbers", () => {
  let state = createInitialJunctionState(JUNCTION_ID);

  // Clear on an empty queue must not go negative.
  const clamped = processInput(state, cleared("NS", "TRUCK", 1), T0);
  state = clamped.nextState;
  assert.equal(queueCount(state, "NS", "TRUCK"), 0);
  assert.equal(state.lastSequenceNo, 1);
  assert.ok(auditTypes(clamped).includes("QUEUE_CLAMPED"));

  state = processInput(state, arrived("NS", "TRUCK", 5), T0 + 10).nextState;
  assert.equal(queueCount(state, "NS", "TRUCK"), 1);
  assert.equal(state.lastSequenceNo, 5);
  const entry = findQueueEntry(state.queues, "NS", "TRUCK");
  assert.equal(entry?.oldestArrivalMs, T0 + 10);

  // Late (stale) events are ignored and never rewind the sequence.
  const stale = processInput(state, arrived("NS", "FORKLIFT", 3), T0 + 20);
  state = stale.nextState;
  assert.equal(queueCount(state, "NS", "FORKLIFT"), 0);
  assert.equal(queueCount(state, "NS", "TRUCK"), 1);
  assert.equal(state.lastSequenceNo, 5);
  assert.ok(auditTypes(stale).includes("STALE_EVENT_IGNORED"));

  state = processInput(state, cleared("NS", "TRUCK", 6), T0 + 30).nextState;
  assert.equal(queueCount(state, "NS", "TRUCK"), 0);
  assert.equal(findQueueEntry(state.queues, "NS", "TRUCK")?.oldestArrivalMs, null);
  assert.equal(state.lastSequenceNo, 6);

  // Duplicate sequence number is also rejected.
  const duplicate = processInput(state, arrived("NS", "TRUCK", 6), T0 + 40);
  assert.equal(queueCount(duplicate.nextState, "NS", "TRUCK"), 0);
  assert.equal(duplicate.nextState.lastSequenceNo, 6);
});

// ---------------------------------------------------------------------------
// Scheduling
// ---------------------------------------------------------------------------
test("phase scoring respects EMERGENCY > TRUCK > FORKLIFT > EMPLOYEE_VEHICLE", () => {
  const base = createInitialJunctionState(JUNCTION_ID);

  const employeeVsTruck = withQueue(
    withQueue(base, "NS", "EMPLOYEE_VEHICLE", 1, T0),
    "EW",
    "TRUCK",
    1,
    T0,
  );
  let decision = selectPhase(employeeVsTruck, T0);
  assert.equal(decision.selectedDirection, "EW");
  assert.equal(decision.selectedPhase, "EW_GREEN");
  assert.ok(
    decision.scores.EW.totalScore > decision.scores.NS.totalScore,
    "truck must outscore an employee vehicle",
  );

  const forkliftVsEmployee = withQueue(
    withQueue(base, "NS", "FORKLIFT", 1, T0),
    "EW",
    "EMPLOYEE_VEHICLE",
    1,
    T0,
  );
  decision = selectPhase(forkliftVsEmployee, T0);
  assert.equal(decision.selectedDirection, "NS");

  // A single emergency must beat a large truck queue.
  const emergencyVsTrucks = withQueue(
    withQueue(base, "NS", "EMERGENCY", 1, T0),
    "EW",
    "TRUCK",
    10,
    T0,
  );
  decision = selectPhase(emergencyVsTrucks, T0);
  assert.equal(decision.selectedDirection, "NS");
  assert.ok(decision.scores.NS.emergencyBonus > 0);
  assert.equal(decision.scores.EW.emergencyBonus, 0);
});

test("anti-starvation protection eventually favors the waiting direction", () => {
  const base = createInitialJunctionState(JUNCTION_ID);

  // NS is green with fresh demand; EW has been waiting.
  const early = withQueue(
    withQueue(base, "NS", "EMPLOYEE_VEHICLE", 5, T0 + 1000),
    "EW",
    "EMPLOYEE_VEHICLE",
    1,
    T0,
  );

  const earlyDecision = selectPhase(early, T0 + 1000, "NS");
  assert.equal(earlyDecision.selectedDirection, "NS");
  assert.equal(earlyDecision.scores.NS.antiStarvationScore, 0);

  // After two minutes the waiting EW direction must win.
  const starved = withQueue(
    withQueue(base, "NS", "EMPLOYEE_VEHICLE", 5, T0 + 120_000),
    "EW",
    "EMPLOYEE_VEHICLE",
    1,
    T0,
  );

  const starvedDecision = selectPhase(starved, T0 + 120_000, "NS");
  assert.equal(starvedDecision.selectedDirection, "EW");
  assert.ok(starvedDecision.scores.EW.antiStarvationScore > 0);
  assert.ok(
    starvedDecision.scores.EW.totalScore >
      starvedDecision.scores.NS.totalScore,
  );

  // Waits are capped so scores stay bounded.
  assert.ok(starvedDecision.scores.EW.oldestWaitMs <= 60_000);
  assert.equal(starvedDecision.scores.EW.waitScore, 120);
  assert.equal(starvedDecision.scores.EW.antiStarvationScore, 300);
});

// ---------------------------------------------------------------------------
// Emergency
// ---------------------------------------------------------------------------
test("EMERGENCY safely preempts an active manual override", () => {
  let state = createInitialJunctionState(JUNCTION_ID);

  state = processInput(state, manual("NS"), T0).nextState;
  assert.equal(state.mode, "MANUAL");
  assert.equal(state.currentPhase, "NS_GREEN");
  assert.equal(state.manualOverrideDirection, "NS");
  assertNoConflictingGreens(state);

  const emergency = processInput(
    state,
    { type: "EMERGENCY", direction: "EW", reason: "ambulance" },
    T0 + 1000,
  );
  state = emergency.nextState;

  assert.equal(state.mode, "EMERGENCY");
  assert.equal(state.manualOverrideDirection, null);
  assert.equal(state.manualOverrideExpiresAtMs, null);
  assert.equal(state.currentPhase, "YELLOW");
  assert.deepEqual(state.desiredSignals, { NS: "YELLOW", EW: "RED" });
  assert.equal(state.targetPhase, "EW_GREEN");
  assertNoConflictingGreens(state);
  assert.ok(auditTypes(emergency).includes("EMERGENCY_PREEMPTED"));

  state = processInput(state, timer("CLEARANCE_PHASE"), T0 + 6000).nextState;
  assert.equal(state.currentPhase, "ALL_RED");
  assertNoConflictingGreens(state);

  state = processInput(state, timer("CLEARANCE_PHASE"), T0 + 8000).nextState;
  assert.equal(state.currentPhase, "EW_GREEN");
  assert.deepEqual(state.desiredSignals, { NS: "RED", EW: "GREEN" });
  assert.equal(state.mode, "EMERGENCY");
  assertNoConflictingGreens(state);
});

test("EMERGENCY from idle ALL_RED goes straight to the emergency green", () => {
  const state = createInitialJunctionState(JUNCTION_ID);

  const emergency = processInput(
    state,
    { type: "EMERGENCY", direction: "NS" },
    T0,
  );

  assert.equal(emergency.nextState.mode, "EMERGENCY");
  assert.equal(emergency.nextState.currentPhase, "NS_GREEN");
  assert.deepEqual(emergency.nextState.desiredSignals, {
    NS: "GREEN",
    EW: "RED",
  });
  assertNoConflictingGreens(emergency.nextState);
});

// ---------------------------------------------------------------------------
// Manual override expiration
// ---------------------------------------------------------------------------
test("manual override TTL expires and returns the junction to AUTOMATIC", () => {
  let state = createInitialJunctionState(JUNCTION_ID);

  state = processInput(state, manual("NS", 1000), T0).nextState;
  assert.equal(state.mode, "MANUAL");
  assert.equal(state.manualOverrideDirection, "NS");
  assert.equal(state.manualOverrideExpiresAtMs, T0 + 1000);

  const expired = processInput(
    state,
    timer("MANUAL_OVERRIDE_EXPIRY"),
    T0 + 1000,
  );
  state = expired.nextState;

  assert.equal(state.mode, "AUTOMATIC");
  assert.equal(state.manualOverrideDirection, null);
  assert.equal(state.manualOverrideExpiresAtMs, null);
  assert.ok(auditTypes(expired).includes("MANUAL_OVERRIDE_EXPIRED"));
});

test("an expired override cannot authorize actions on a later input", () => {
  let state = createInitialJunctionState(JUNCTION_ID);
  state = processInput(state, manual("NS", 1000), T0).nextState;

  const later = processInput(
    state,
    arrived("NS", "EMPLOYEE_VEHICLE", 1),
    T0 + 1500,
  );
  state = later.nextState;

  assert.equal(state.mode, "AUTOMATIC");
  assert.equal(state.manualOverrideDirection, null);
  assert.ok(auditTypes(later).includes("MANUAL_OVERRIDE_EXPIRED"));
});

// ---------------------------------------------------------------------------
// Controller responses & degradation
// ---------------------------------------------------------------------------
test("ACK with matching signals keeps the controller ONLINE", () => {
  let state = createInitialJunctionState(JUNCTION_ID);
  state = processInput(state, manual("NS"), T0).nextState;

  const acked = processInput(
    state,
    { type: "CONTROLLER_ACK", response: "ACK" },
    T0 + 100,
  );
  state = acked.nextState;

  assert.equal(state.mode, "MANUAL");
  assert.equal(state.controllerStatus, "ONLINE");
  assert.deepEqual(state.actualSignals, { NS: "GREEN", EW: "RED" });
  assert.equal(state.pendingAckDeadlineMs, null);
  assert.ok(auditTypes(acked).includes("CONTROLLER_ACKED"));
});

test("NACK moves the junction to DEGRADED with fail-safe ALL_RED", () => {
  let state = createInitialJunctionState(JUNCTION_ID);
  state = processInput(state, manual("NS"), T0).nextState;

  const nacked = processInput(
    state,
    { type: "CONTROLLER_ACK", response: "NACK", reason: "coil fault" },
    T0 + 100,
  );
  state = nacked.nextState;

  assert.equal(state.mode, "DEGRADED");
  assert.equal(state.controllerStatus, "DEGRADED");
  assert.deepEqual(state.desiredSignals, { NS: "RED", EW: "RED" });
  assert.equal(state.currentPhase, "ALL_RED");
  assert.equal(state.transitionEndsAtMs, null);

  const degradeAudit = nacked.emittedAuditEvents.find(
    (event) => event.type === "DEGRADED",
  );
  assert.ok(degradeAudit);
  assert.ok(
    (degradeAudit.details.reasons as string[]).includes("CONTROLLER_NACK"),
  );
});

test("OFFLINE moves the junction to DEGRADED and marks the controller offline", () => {
  let state = createInitialJunctionState(JUNCTION_ID);
  state = processInput(state, manual("EW"), T0).nextState;

  const offline = processInput(
    state,
    { type: "CONTROLLER_ACK", response: "OFFLINE" },
    T0 + 100,
  );

  assert.equal(offline.nextState.mode, "DEGRADED");
  assert.equal(offline.nextState.controllerStatus, "OFFLINE");
  assert.deepEqual(offline.nextState.desiredSignals, {
    NS: "RED",
    EW: "RED",
  });
});

test("ACK with divergent actual signals degrades the junction", () => {
  let state = createInitialJunctionState(JUNCTION_ID);
  state = processInput(state, manual("NS"), T0).nextState;

  const divergent = processInput(
    state,
    {
      type: "CONTROLLER_ACK",
      response: "ACK",
      actualSignals: { NS: "RED", EW: "GREEN" },
    },
    T0 + 100,
  );
  state = divergent.nextState;

  assert.equal(state.mode, "DEGRADED");
  assert.equal(state.controllerStatus, "DEGRADED");
  const degradeAudit = divergent.emittedAuditEvents.find(
    (event) => event.type === "DEGRADED",
  );
  assert.ok(degradeAudit);
  assert.ok(
    (degradeAudit.details.reasons as string[]).includes("SIGNAL_DIVERGENCE"),
  );
});

test("ACK reporting conflicting greens degrades the junction", () => {
  let state = createInitialJunctionState(JUNCTION_ID);
  state = processInput(state, manual("NS"), T0).nextState;

  const conflicting = processInput(
    state,
    {
      type: "CONTROLLER_ACK",
      response: "ACK",
      actualSignals: { NS: "GREEN", EW: "GREEN" },
    },
    T0 + 100,
  );

  assert.equal(conflicting.nextState.mode, "DEGRADED");
  const degradeAudit = conflicting.emittedAuditEvents.find(
    (event) => event.type === "DEGRADED",
  );
  assert.ok(degradeAudit);
  assert.ok(
    (degradeAudit.details.reasons as string[]).includes("CONFLICTING_GREENS"),
  );
});

test("an ACK timeout timer degrades the junction", () => {
  let state = createInitialJunctionState(JUNCTION_ID);
  state = processInput(state, manual("NS"), T0).nextState;
  assert.equal(state.pendingAckDeadlineMs, T0 + 2000);

  const timedOut = processInput(
    state,
    timer("ACK_TIMEOUT"),
    T0 + 2000,
  );

  assert.equal(timedOut.nextState.mode, "DEGRADED");
  assert.equal(timedOut.nextState.controllerStatus, "DEGRADED");
  const degradeAudit = timedOut.emittedAuditEvents.find(
    (event) => event.type === "DEGRADED",
  );
  assert.ok(degradeAudit);
  assert.ok(
    (degradeAudit.details.reasons as string[]).includes("ACK_TIMEOUT"),
  );
});

// ---------------------------------------------------------------------------
// Invariant helpers
// ---------------------------------------------------------------------------
test("invariant helpers detect conflicts and divergence directly", () => {
  assert.equal(
    hasConflictingGreens({ NS: "GREEN", EW: "GREEN" }),
    true,
  );
  assert.equal(hasConflictingGreens({ NS: "GREEN", EW: "RED" }), false);

  const violations = detectSignalDivergence(
    { NS: "GREEN", EW: "RED" },
    { NS: "RED", EW: "RED" },
  );
  assert.equal(violations.length, 1);
  assert.equal(violations[0]?.code, "SIGNAL_DIVERGENCE");
  assert.deepEqual(violations[0]?.directions, ["NS"]);
});

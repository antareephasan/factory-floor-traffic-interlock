/**
 * Pure safety invariants and validation helpers.
 *
 * No I/O, no framework imports, no clocks: every function is deterministic
 * given its arguments and safe to unit test directly.
 */

import type {
  Direction,
  JunctionState,
  Phase,
  SignalMap,
  SignalState,
} from "./types";

// ---------------------------------------------------------------------------
// Violations
// ---------------------------------------------------------------------------
export type SafetyViolationCode =
  | "CONFLICTING_GREENS"
  | "ILLEGAL_PHASE_TRANSITION"
  | "SIGNAL_DIVERGENCE"
  | "CONTROLLER_NACK"
  | "CONTROLLER_OFFLINE"
  | "ACK_TIMEOUT";

export interface SafetyViolation {
  code: SafetyViolationCode;
  message: string;
  directions?: Direction[];
  details?: Record<string, unknown>;
}

export const SAFETY_VIOLATION_MESSAGES: Readonly<
  Record<SafetyViolationCode, string>
> = Object.freeze({
  CONFLICTING_GREENS:
    "NS and EW must never both be GREEN: conflicting greens are unsafe.",
  ILLEGAL_PHASE_TRANSITION:
    "Illegal transition: clearance must follow GREEN -> YELLOW (5000ms) -> ALL_RED (2000ms) -> GREEN, never GREEN -> GREEN.",
  SIGNAL_DIVERGENCE:
    "Actual signals diverge from desired signals; the junction must fail safe to DEGRADED.",
  CONTROLLER_NACK: "The controller rejected the desired signals (NACK).",
  CONTROLLER_OFFLINE: "The controller is offline and cannot apply signals.",
  ACK_TIMEOUT:
    "The controller did not acknowledge the desired signals before the ACK timeout.",
});

export class SafetyInvariantError extends Error {
  readonly violations: readonly SafetyViolation[];

  constructor(violations: readonly SafetyViolation[]) {
    super(violations.map((violation) => violation.message).join(" "));
    this.name = "SafetyInvariantError";
    this.violations = violations;
  }
}

// ---------------------------------------------------------------------------
// Conflicting greens
// ---------------------------------------------------------------------------
/** Directions currently shown GREEN (0, 1 or 2 entries). */
export function greenDirections(signals: SignalMap): Direction[] {
  const green = (Object.keys(signals) as Direction[]).filter(
    (direction) => signals[direction] === "GREEN",
  );
  return green;
}

/** True when NS and EW are both GREEN. */
export function hasConflictingGreens(signals: SignalMap): boolean {
  return greenDirections(signals).length > 1;
}

export function validateNoConflictingGreens(
  signals: SignalMap,
  label = "signals",
): SafetyViolation[] {
  const green = greenDirections(signals);
  if (green.length <= 1) return [];

  return [
    {
      code: "CONFLICTING_GREENS",
      message: SAFETY_VIOLATION_MESSAGES.CONFLICTING_GREENS,
      directions: green,
      details: { label, signals },
    },
  ];
}

/** Throws SafetyInvariantError when both directions are GREEN. */
export function assertNoConflictingGreens(signals: SignalMap): void {
  const violations = validateNoConflictingGreens(signals);
  if (violations.length > 0) throw new SafetyInvariantError(violations);
}

// ---------------------------------------------------------------------------
// Phase transitions
// ---------------------------------------------------------------------------
/**
 * Legal successor phases. YELLOW and ALL_RED are shared by both directions;
 * the outgoing direction is carried in `targetPhase`.
 */
export const ALLOWED_PHASE_TRANSITIONS: Readonly<
  Record<Phase, readonly Phase[]>
> = Object.freeze({
  NS_GREEN: ["YELLOW"],
  EW_GREEN: ["YELLOW"],
  YELLOW: ["ALL_RED"],
  ALL_RED: ["NS_GREEN", "EW_GREEN"],
});

/**
 * Returns true only for a genuine, safe transition.
 * Same-phase calls are handled as no-ops by the engine and are NOT transitions,
 * so `NS_GREEN -> NS_GREEN` is false just like `NS_GREEN -> EW_GREEN`.
 */
export function isValidPhaseTransition(from: Phase, to: Phase): boolean {
  return ALLOWED_PHASE_TRANSITIONS[from].includes(to);
}

export function validatePhaseTransition(from: Phase, to: Phase): SafetyViolation[] {
  if (isValidPhaseTransition(from, to)) return [];

  return [
    {
      code: "ILLEGAL_PHASE_TRANSITION",
      message: `${SAFETY_VIOLATION_MESSAGES.ILLEGAL_PHASE_TRANSITION} (requested ${from} -> ${to})`,
      details: { from, to },
    },
  ];
}

// ---------------------------------------------------------------------------
// Desired vs. actual divergence
// ---------------------------------------------------------------------------
/**
 * Compares the desired and controller-reported signal maps. Transient
 * divergence is expected while the PLC is applying a change, so the engine
 * evaluates this on ACK / failure only.
 */
export function detectSignalDivergence(
  desiredSignals: SignalMap,
  actualSignals: SignalMap,
): SafetyViolation[] {
  const violations: SafetyViolation[] = [];

  for (const direction of Object.keys(desiredSignals) as Direction[]) {
    const desired = desiredSignals[direction];
    const actual = actualSignals[direction];
    if (desired !== actual) {
      violations.push({
        code: "SIGNAL_DIVERGENCE",
        message: `${SAFETY_VIOLATION_MESSAGES.SIGNAL_DIVERGENCE} (${direction}: desired ${desired}, actual ${actual})`,
        directions: [direction],
        details: { direction, desired, actual },
      });
    }
  }

  return violations;
}

// ---------------------------------------------------------------------------
// Controller failures
// ---------------------------------------------------------------------------
export function evaluateControllerResponse(
  response: "NACK" | "OFFLINE",
): SafetyViolation[] {
  if (response === "NACK") {
    return [
      {
        code: "CONTROLLER_NACK",
        message: SAFETY_VIOLATION_MESSAGES.CONTROLLER_NACK,
      },
    ];
  }

  return [
    {
      code: "CONTROLLER_OFFLINE",
      message: SAFETY_VIOLATION_MESSAGES.CONTROLLER_OFFLINE,
    },
  ];
}

export function ackTimeoutViolation(): SafetyViolation {
  return {
    code: "ACK_TIMEOUT",
    message: SAFETY_VIOLATION_MESSAGES.ACK_TIMEOUT,
  };
}

/**
 * Explicit degradation reasons for a junction snapshot:
 * conflicting greens (desired or actual) and/or desired/actual divergence.
 */
export function findDegradationReasons(
  state: Pick<JunctionState, "desiredSignals" | "actualSignals">,
): SafetyViolation[] {
  return [
    ...validateNoConflictingGreens(state.desiredSignals, "desiredSignals"),
    ...validateNoConflictingGreens(state.actualSignals, "actualSignals"),
    ...detectSignalDivergence(state.desiredSignals, state.actualSignals),
  ];
}

/** Throws when the snapshot violates a hard safety invariant. */
export function assertJunctionSafety(
  state: Pick<JunctionState, "desiredSignals" | "actualSignals">,
): void {
  const violations = findDegradationReasons(state);
  if (violations.length > 0) throw new SafetyInvariantError(violations);
}

export interface ControllerHealthInput {
  response?: "ACK" | "NACK" | "OFFLINE" | "DELAYED";
  ackTimedOut?: boolean;
  desiredSignals?: SignalMap;
  actualSignals?: SignalMap;
}

/**
 * Aggregates every controller-related failure mode into explicit reasons.
 * Used by the service layer when persisting health/audit records.
 */
export function findControllerFailureReasons(
  input: ControllerHealthInput,
): SafetyViolation[] {
  const violations: SafetyViolation[] = [];

  if (input.response === "NACK" || input.response === "OFFLINE") {
    violations.push(...evaluateControllerResponse(input.response));
  }
  if (input.ackTimedOut) {
    violations.push(ackTimeoutViolation());
  }
  if (input.desiredSignals && input.actualSignals) {
    violations.push(
      ...detectSignalDivergence(input.desiredSignals, input.actualSignals),
    );
  }

  return violations;
}

/** True when a signal state is a valid green/yellow/red value. */
export function isSignalState(value: unknown): value is SignalState {
  return value === "GREEN" || value === "YELLOW" || value === "RED";
}

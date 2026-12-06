/**
 * Deterministic phase scheduling for NS vs. EW.
 *
 * Scoring formula (all terms are non-negative):
 *
 *   demandScore        = Σ (count(vehicleType) * VEHICLE_PRIORITY_WEIGHTS[vehicleType])
 *   waitSeconds        = min(max(nowMs - oldestArrivalMs, 0), MAX_WAIT_BONUS_MS) / 1000
 *   waitScore          = waitSeconds * WAIT_TIME_WEIGHT_PER_SECOND
 *   antiStarvation     = 0 for the currently-green direction,
 *                        waitSeconds * ANTI_STARVATION_WEIGHT_PER_SECOND otherwise
 *   emergencyBonus     = EMERGENCY_PRIORITY_BONUS if any EMERGENCY is queued
 *   totalScore         = demandScore + waitScore + antiStarvation + emergencyBonus
 *
 * The direction with the higher totalScore wins. Ties keep the currently-green
 * direction if it has demand, otherwise resolve to NS for determinism.
 */

import {
  DIRECTIONS,
  PHASES,
  GREEN_PHASE_BY_DIRECTION,
  VEHICLE_PRIORITY_WEIGHTS,
  findQueueEntry,
  isGreenPhase,
  type Direction,
  type JunctionState,
  type Phase,
  type QueueEntry,
} from "./types";

// ---------------------------------------------------------------------------
// Exported constants (the exact formula inputs)
// ---------------------------------------------------------------------------
export const DEMAND_COUNT_WEIGHT = 1;
export const WAIT_TIME_WEIGHT_PER_SECOND = 2;
export const ANTI_STARVATION_WEIGHT_PER_SECOND = 5;
export const MAX_WAIT_BONUS_MS = 60_000;
export const EMERGENCY_PRIORITY_BONUS = 100_000;

export const SCHEDULER_FORMULA =
  "score = Σ(count × priorityWeight) + min(max(now - oldestArrival, 0), 60000)/1000 × 2 " +
  "+ (non-active ? min(wait, 60000)/1000 × 5 : 0) + (emergency queued ? 100000 : 0)";

/** Anti-starvation never boosts more than this many seconds of waiting. */
export const MAX_SCORED_WAIT_MS = MAX_WAIT_BONUS_MS;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
export interface PhaseScoreBreakdown {
  direction: Direction;
  /** Σ count × priority weight. */
  demandScore: number;
  /** Cap-weighted oldest wait. */
  waitScore: number;
  /** Extra weight for a direction that is not currently green. */
  antiStarvationScore: number;
  /** Large constant awarded when any EMERGENCY is queued. */
  emergencyBonus: number;
  totalScore: number;
  queueCount: number;
  oldestWaitMs: number;
}

export type SchedulerReason =
  | "NO_DEMAND"
  | "HIGHER_SCORE"
  | "TIE_KEEP_ACTIVE"
  | "TIE_DEFAULT_NS"
  | "ONLY_ONE_DIRECTION";

export interface SchedulerDecision {
  selectedDirection: Direction | null;
  selectedPhase: Phase | null;
  activeDirection: Direction | null;
  scores: Record<Direction, PhaseScoreBreakdown>;
  reason: SchedulerReason;
}

type SchedulerState = Pick<JunctionState, "queues">;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function entriesFor(
  queues: readonly QueueEntry[],
  direction: Direction,
): QueueEntry[] {
  return queues.filter((entry) => entry.direction === direction);
}

export function hasDirectionDemand(
  state: SchedulerState,
  direction: Direction,
): boolean {
  return entriesFor(state.queues, direction).some(
    (entry) => Math.max(0, entry.count) > 0,
  );
}

function oldestWaitMs(
  queues: readonly QueueEntry[],
  direction: Direction,
  nowMs: number,
): number {
  let oldest = Number.POSITIVE_INFINITY;

  for (const entry of entriesFor(queues, direction)) {
    if (entry.count > 0 && entry.oldestArrivalMs !== null) {
      oldest = Math.min(oldest, entry.oldestArrivalMs);
    }
  }

  if (!Number.isFinite(oldest)) return 0;
  return Math.max(0, nowMs - oldest);
}

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------
export function scoreDirection(
  state: SchedulerState,
  direction: Direction,
  nowMs: number,
  activeDirection: Direction | null = null,
): PhaseScoreBreakdown {
  const entries = entriesFor(state.queues, direction);

  let demandScore = 0;
  let queueCount = 0;
  let emergencyQueued = false;

  for (const entry of entries) {
    const count = Math.max(0, entry.count);
    if (count === 0) continue;

    queueCount += count;
    demandScore += count * VEHICLE_PRIORITY_WEIGHTS[entry.vehicleType];
    if (entry.vehicleType === "EMERGENCY") emergencyQueued = true;
  }

  const oldestWait = Math.min(
    oldestWaitMs(state.queues, direction, nowMs),
    MAX_SCORED_WAIT_MS,
  );
  const waitSeconds = oldestWait / 1000;

  const waitScore = waitSeconds * WAIT_TIME_WEIGHT_PER_SECOND;
  const antiStarvationScore =
    direction === activeDirection
      ? 0
      : waitSeconds * ANTI_STARVATION_WEIGHT_PER_SECOND;
  const emergencyBonus = emergencyQueued ? EMERGENCY_PRIORITY_BONUS : 0;

  return {
    direction,
    demandScore: demandScore * DEMAND_COUNT_WEIGHT,
    waitScore,
    antiStarvationScore,
    emergencyBonus,
    totalScore:
      demandScore * DEMAND_COUNT_WEIGHT +
      waitScore +
      antiStarvationScore +
      emergencyBonus,
    queueCount,
    oldestWaitMs: oldestWait,
  };
}

// ---------------------------------------------------------------------------
// Selection
// ---------------------------------------------------------------------------
export function selectPhase(
  state: SchedulerState,
  nowMs: number,
  activeDirection: Direction | null = null,
): SchedulerDecision {
  const scores: Record<Direction, PhaseScoreBreakdown> = {
    NS: scoreDirection(state, "NS", nowMs, activeDirection),
    EW: scoreDirection(state, "EW", nowMs, activeDirection),
  };

  const nsDemand = hasDirectionDemand(state, "NS");
  const ewDemand = hasDirectionDemand(state, "EW");

  const decision = (
    selectedDirection: Direction | null,
    reason: SchedulerReason,
  ): SchedulerDecision => ({
    selectedDirection,
    selectedPhase:
      selectedDirection === null
        ? null
        : GREEN_PHASE_BY_DIRECTION[selectedDirection],
    activeDirection,
    scores,
    reason,
  });

  if (!nsDemand && !ewDemand) return decision(null, "NO_DEMAND");
  if (nsDemand && !ewDemand) return decision("NS", "ONLY_ONE_DIRECTION");
  if (ewDemand && !nsDemand) return decision("EW", "ONLY_ONE_DIRECTION");

  if (scores.NS.totalScore > scores.EW.totalScore) {
    return decision("NS", "HIGHER_SCORE");
  }
  if (scores.EW.totalScore > scores.NS.totalScore) {
    return decision("EW", "HIGHER_SCORE");
  }

  // Deterministic tie-breaking.
  if (activeDirection !== null && hasDirectionDemand(state, activeDirection)) {
    return decision(activeDirection, "TIE_KEEP_ACTIVE");
  }
  return decision("NS", "TIE_DEFAULT_NS");
}

/** Convenience: the green phase that should be served next, if any. */
export function selectNextGreenPhase(
  state: SchedulerState,
  nowMs: number,
  activeDirection: Direction | null = null,
): Phase | null {
  return selectPhase(state, nowMs, activeDirection).selectedPhase;
}

/** True when `phase` is one of the exported phase constants. */
export function isPhase(value: unknown): value is Phase {
  return (PHASES as readonly unknown[]).includes(value);
}

/** Directions in a stable order, for deterministic iteration. */
export const SCHEDULER_DIRECTIONS = DIRECTIONS;

/** True when a green phase belongs to the given direction. */
export function greenPhaseFor(direction: Direction): Phase {
  return GREEN_PHASE_BY_DIRECTION[direction];
}

/** Re-exported guard for callers that need to distinguish yellow/all-red. */
export { isGreenPhase };

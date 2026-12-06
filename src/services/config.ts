/**
 * Service-layer configuration.
 *
 * `CLEARANCE_SCALE` is the fast-local-testing switch required by AGENTS.md: it
 * multiplies only the safety clearance durations (yellow/all-red), so a full
 * GREEN -> YELLOW -> ALL_RED -> GREEN cycle can be observed in milliseconds
 * while the defaults stay 5000ms / 2000ms.
 */

import {
  DEFAULT_TIMING_CONFIG,
  type ControllerResponse,
  type TimingConfig,
} from "@/domain/types";

const CONTROLLER_SIMULATION_RESPONSES: readonly ControllerResponse[] = [
  "ACK",
  "DELAYED",
  "NACK",
  "OFFLINE",
];

function readNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;

  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    console.warn(`[config] ${name}="${raw}" is not a number; using ${fallback}`);
    return fallback;
  }
  return parsed;
}

/** Default timings from the environment, applied to every junction. */
export function defaultTimings(): TimingConfig {
  const clearanceScale = readNumber(
    "CLEARANCE_SCALE",
    DEFAULT_TIMING_CONFIG.clearanceScale,
  );

  return {
    yellowDurationMs: readNumber(
      "YELLOW_DURATION_MS",
      DEFAULT_TIMING_CONFIG.yellowDurationMs,
    ),
    allRedDurationMs: readNumber(
      "ALL_RED_DURATION_MS",
      DEFAULT_TIMING_CONFIG.allRedDurationMs,
    ),
    // Only the two clearance steps are scaled.
    clearanceScale: clearanceScale > 0 ? clearanceScale : 1,
    ackTimeoutMs: readNumber("ACK_TIMEOUT_MS", DEFAULT_TIMING_CONFIG.ackTimeoutMs),
    manualOverrideDefaultTtlMs: readNumber(
      "MANUAL_OVERRIDE_TTL_MS",
      DEFAULT_TIMING_CONFIG.manualOverrideDefaultTtlMs,
    ),
  };
}

export interface ControllerSimulationConfig {
  /**
   * Response the simulated PLC returns to a new desired-signal set.
   * Set CONTROLLER_SIMULATION=off to disable and drive /api/controller/ack
   * manually (useful for NACK/OFFLINE testing).
   */
  response: ControllerResponse | null;
  /** Optional simulated delay before the controller responds. */
  delayMs: number;
}

export function controllerSimulationConfig(): ControllerSimulationConfig {
  const raw = (process.env.CONTROLLER_SIMULATION ?? "ACK").trim().toUpperCase();
  if (raw === "OFF" || raw === "NONE" || raw === "DISABLED") {
    return { response: null, delayMs: 0 };
  }

  const match = CONTROLLER_SIMULATION_RESPONSES.find((response) => response === raw);
  const delayMs = Math.max(0, readNumber("CONTROLLER_SIMULATION_DELAY_MS", 40));

  return { response: match ?? "ACK", delayMs };
}

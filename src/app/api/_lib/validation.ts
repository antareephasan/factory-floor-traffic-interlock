/**
 * Payload validation for the REST API. Clients only ever submit intents,
 * events and commands — never raw signal states.
 */

import {
  CONTROLLER_RESPONSES,
  DIRECTIONS,
  MODES,
  SIGNAL_STATES,
  VEHICLE_TYPES,
  isDirection,
  type ControllerResponse,
  type Direction,
  type Mode,
  type SignalMap,
  type TimingConfig,
  type VehicleTelemetryEvent,
  type VehicleType,
} from "@/domain/types";
import type { AuditLogFilters, CreateJunctionInput } from "@/db/repository";
import type { ControllerAckRequest, OperatorCommand } from "@/services/junction-manager";
import { HttpError } from "./errors";

// ---------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------
function invalid(field: string, message: string): never {
  throw new HttpError(400, "INVALID_PAYLOAD", message, { field });
}

function requireNonEmptyString(
  body: Record<string, unknown>,
  field: string,
  maxLength = 128,
): string {
  const value = body[field];
  if (typeof value !== "string" || value.trim() === "") {
    invalid(field, `${field} must be a non-empty string.`);
  }
  if (value.length > maxLength) {
    invalid(field, `${field} must be at most ${maxLength} characters.`);
  }
  return value.trim();
}

function optionalString(
  body: Record<string, unknown>,
  field: string,
  maxLength = 500,
): string | undefined {
  const value = body[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") invalid(field, `${field} must be a string.`);
  if (value.length > maxLength) {
    invalid(field, `${field} must be at most ${maxLength} characters.`);
  }
  return value.trim();
}

function optionalFiniteNumber(
  body: Record<string, unknown>,
  field: string,
  options: { min: number; max: number; integer?: boolean },
): number | undefined {
  const value = body[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    invalid(field, `${field} must be a finite number.`);
  }
  if (options.integer && !Number.isInteger(value)) {
    invalid(field, `${field} must be an integer.`);
  }
  if (value < options.min || value > options.max) {
    invalid(field, `${field} must be between ${options.min} and ${options.max}.`);
  }
  return value;
}

function requireDirection(body: Record<string, unknown>, field: string): Direction {
  const value = body[field];
  if (!isDirection(value)) {
    invalid(field, `${field} must be one of: ${DIRECTIONS.join(", ")}.`);
  }
  return value;
}

function requireVehicleType(body: Record<string, unknown>, field: string): VehicleType {
  const value = body[field];
  if (typeof value !== "string" || !(VEHICLE_TYPES as readonly string[]).includes(value)) {
    invalid(field, `${field} must be one of: ${VEHICLE_TYPES.join(", ")}.`);
  }
  return value as VehicleType;
}

function parseTimestamp(body: Record<string, unknown>): number {
  const value = body.timestamp;
  if (typeof value === "number" && Number.isFinite(value)) {
    if (value < 0) invalid("timestamp", "timestamp must be a non-negative epoch (ms).");
    return Math.trunc(value);
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  invalid("timestamp", "timestamp must be an ISO-8601 string or epoch milliseconds.");
}

// ---------------------------------------------------------------------------
// POST /api/telemetry/events
// ---------------------------------------------------------------------------
const TELEMETRY_EVENT_TYPES = ["VEHICLE_ARRIVED", "VEHICLE_CLEARED"] as const;

export function parseTelemetryPayload(
  body: Record<string, unknown>,
): VehicleTelemetryEvent {
  const eventType = body.event_type;
  if (
    typeof eventType !== "string" ||
    !(TELEMETRY_EVENT_TYPES as readonly string[]).includes(eventType)
  ) {
    invalid(
      "event_type",
      `event_type must be one of: ${TELEMETRY_EVENT_TYPES.join(", ")}.`,
    );
  }

  const sequenceNo = body.sequence_no;
  if (
    typeof sequenceNo !== "number" ||
    !Number.isInteger(sequenceNo) ||
    sequenceNo < 0
  ) {
    invalid("sequence_no", "sequence_no must be a non-negative integer.");
  }

  return {
    type: eventType as (typeof TELEMETRY_EVENT_TYPES)[number],
    eventId: requireNonEmptyString(body, "event_id"),
    junctionId: requireNonEmptyString(body, "junction_id", 64),
    vehicleId: requireNonEmptyString(body, "vehicle_id"),
    vehicleType: requireVehicleType(body, "vehicle_type"),
    direction: requireDirection(body, "direction"),
    sequenceNo,
    timestampMs: parseTimestamp(body),
  };
}

// ---------------------------------------------------------------------------
// POST /api/junctions/:id/commands
// ---------------------------------------------------------------------------
const COMMAND_TYPES = [
  "MANUAL_GREEN_REQUEST",
  "RETURN_TO_AUTOMATIC",
  "EMERGENCY",
] as const;

const MAX_MANUAL_DURATION_MS = 24 * 60 * 60 * 1000;

export function parseCommandPayload(body: Record<string, unknown>): OperatorCommand {
  const commandType = body.command_type;
  if (
    typeof commandType !== "string" ||
    !(COMMAND_TYPES as readonly string[]).includes(commandType)
  ) {
    invalid(
      "command_type",
      `command_type must be one of: ${COMMAND_TYPES.join(", ")}.`,
    );
  }

  if (commandType === "MANUAL_GREEN_REQUEST") {
    const durationMs = optionalFiniteNumber(body, "duration_ms", {
      min: 1,
      max: MAX_MANUAL_DURATION_MS,
      integer: true,
    });
    return {
      type: "MANUAL_GREEN_REQUEST",
      direction: requireDirection(body, "direction"),
      ...(durationMs === undefined ? {} : { durationMs }),
      ...(optionalString(body, "requested_by") === undefined
        ? {}
        : { requestedBy: optionalString(body, "requested_by") }),
    };
  }

  if (commandType === "EMERGENCY") {
    return {
      type: "EMERGENCY",
      direction: requireDirection(body, "direction"),
      ...(optionalString(body, "reason") === undefined
        ? {}
        : { reason: optionalString(body, "reason") }),
    };
  }

  return { type: "RETURN_TO_AUTOMATIC" };
}

// ---------------------------------------------------------------------------
// POST /api/controller/ack
// ---------------------------------------------------------------------------
export function parseSignalMap(
  value: unknown,
  field: string,
): SignalMap | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    invalid(field, `${field} must be an object with NS and EW signal states.`);
  }

  const record = value as Record<string, unknown>;
  const ns = record.NS;
  const ew = record.EW;
  const valid = (candidate: unknown): candidate is SignalMap["NS"] =>
    typeof candidate === "string" &&
    (SIGNAL_STATES as readonly string[]).includes(candidate);

  if (!valid(ns) || !valid(ew)) {
    invalid(
      field,
      `${field}.NS and ${field}.EW must be one of: ${SIGNAL_STATES.join(", ")}.`,
    );
  }
  return { NS: ns, EW: ew };
}

export function parseControllerAckPayload(
  body: Record<string, unknown>,
): { junctionId: string; request: ControllerAckRequest } {
  const response = body.response;
  if (
    typeof response !== "string" ||
    !(CONTROLLER_RESPONSES as readonly string[]).includes(response)
  ) {
    invalid(
      "response",
      `response must be one of: ${CONTROLLER_RESPONSES.join(", ")}.`,
    );
  }

  const delayMs = optionalFiniteNumber(body, "delay_ms", {
    min: 0,
    max: 10 * 60 * 1000,
    integer: true,
  });
  const actualSignals = parseSignalMap(body.actual_signals, "actual_signals");
  const reason = optionalString(body, "reason");

  return {
    junctionId: requireNonEmptyString(body, "junction_id", 64),
    request: {
      response: response as ControllerResponse,
      ...(actualSignals ? { actualSignals } : {}),
      ...(reason === undefined ? {} : { reason }),
      ...(delayMs === undefined ? {} : { delayMs }),
    },
  };
}

// ---------------------------------------------------------------------------
// POST /api/junctions
// ---------------------------------------------------------------------------
const JUNCTION_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

const TIMING_FIELDS = [
  "yellowDurationMs",
  "allRedDurationMs",
  "clearanceScale",
  "ackTimeoutMs",
  "manualOverrideDefaultTtlMs",
] as const;

export function parseCreateJunctionPayload(
  body: Record<string, unknown>,
): CreateJunctionInput {
  const id = requireNonEmptyString(body, "id", 64);
  if (!JUNCTION_ID_PATTERN.test(id)) {
    invalid(
      "id",
      "id must be 1-64 lowercase letters, digits or dashes, starting and ending with a letter or digit.",
    );
  }

  const name = requireNonEmptyString(body, "name", 120);

  const timingsBody = body.timings;
  const timings: Partial<TimingConfig> = {};

  if (timingsBody !== undefined && timingsBody !== null) {
    if (typeof timingsBody !== "object" || Array.isArray(timingsBody)) {
      invalid("timings", "timings must be an object.");
    }
    const record = timingsBody as Record<string, unknown>;
    for (const field of TIMING_FIELDS) {
      const value = record[field];
      if (value === undefined || value === null) continue;
      if (typeof value !== "number" || !Number.isFinite(value)) {
        invalid(`timings.${field}`, `timings.${field} must be a finite number.`);
      }
      if (value < 0) {
        invalid(`timings.${field}`, `timings.${field} must be >= 0.`);
      }
      if (field === "clearanceScale" && value <= 0) {
        invalid("timings.clearanceScale", "timings.clearanceScale must be > 0.");
      }
      timings[field] = value;
    }
  }

  return {
    id,
    name,
    ...(Object.keys(timings).length > 0 ? { timings } : {}),
  };
}

// ---------------------------------------------------------------------------
// GET /api/junctions/:id/history
// ---------------------------------------------------------------------------
export function parseHistoryFilters(searchParams: URLSearchParams): AuditLogFilters {
  const filters: AuditLogFilters = {};

  const eventType = searchParams.get("event_type");
  if (eventType !== null && eventType.trim() !== "") {
    if (eventType.length > 64) {
      invalid("event_type", "event_type must be at most 64 characters.");
    }
    filters.eventType = eventType.trim();
  }

  const direction = searchParams.get("direction");
  if (direction !== null && direction.trim() !== "") {
    if (!isDirection(direction)) {
      invalid("direction", "direction must be one of: NS, EW.");
    }
    filters.direction = direction;
  }

  const mode = searchParams.get("mode");
  if (mode !== null && mode.trim() !== "") {
    if (!(MODES as readonly string[]).includes(mode)) {
      invalid("mode", `mode must be one of: ${MODES.join(", ")}.`);
    }
    filters.mode = mode as Mode;
  }

  const limit = searchParams.get("limit");
  if (limit !== null && limit.trim() !== "") {
    const parsed = Number(limit);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 500) {
      invalid("limit", "limit must be an integer between 1 and 500.");
    }
    filters.limit = parsed;
  }

  const offset = searchParams.get("offset");
  if (offset !== null && offset.trim() !== "") {
    const parsed = Number(offset);
    if (!Number.isInteger(parsed) || parsed < 0) {
      invalid("offset", "offset must be a non-negative integer.");
    }
    filters.offset = parsed;
  }

  return filters;
}

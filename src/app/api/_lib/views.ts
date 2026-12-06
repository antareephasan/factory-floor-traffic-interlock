/**
 * Serialization of persisted junction state for the operator console API.
 * Times are exposed as ISO-8601 strings; signal/phase/mode values are the
 * domain enums, unchanged.
 */

import type { AuditEvent, Direction } from "@/domain/types";
import type { AuditLogEntry, JunctionSnapshot } from "@/db/repository";

function iso(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

export function junctionView(snapshot: JunctionSnapshot): Record<string, unknown> {
  const { state } = snapshot;

  const totals: Record<Direction, number> = { NS: 0, EW: 0 };
  for (const entry of state.queues) {
    totals[entry.direction] += Math.max(0, entry.count);
  }

  return {
    id: snapshot.junctionId,
    name: snapshot.name,
    mode: state.mode,
    controller_status: state.controllerStatus,
    current_phase: state.currentPhase,
    target_phase: state.targetPhase,
    desired_signals: state.desiredSignals,
    actual_signals: state.actualSignals,
    transition_ends_at: iso(state.transitionEndsAtMs),
    manual_override: {
      direction: state.manualOverrideDirection,
      expires_at: iso(state.manualOverrideExpiresAtMs),
    },
    pending_ack_deadline_at: iso(state.pendingAckDeadlineMs),
    last_sequence_no: state.lastSequenceNo,
    queues: state.queues.map((entry) => ({
      direction: entry.direction,
      vehicle_type: entry.vehicleType,
      count: Math.max(0, entry.count),
      oldest_arrival_at: iso(entry.oldestArrivalMs),
    })),
    queue_totals: totals,
    timings: snapshot.timings,
    created_at: snapshot.createdAt,
    updated_at: snapshot.updatedAt,
  };
}

export function auditEventView(event: AuditEvent): Record<string, unknown> {
  return {
    event_type: event.type,
    at: new Date(event.atMs).toISOString(),
    direction:
      typeof event.details.direction === "string" ? event.details.direction : null,
    details: event.details,
  };
}

export function auditLogView(entry: AuditLogEntry): Record<string, unknown> {
  return {
    id: entry.id,
    junction_id: entry.junctionId,
    event_type: entry.eventType,
    mode: entry.mode,
    direction: entry.direction,
    details: entry.details,
    created_at: entry.createdAt,
  };
}

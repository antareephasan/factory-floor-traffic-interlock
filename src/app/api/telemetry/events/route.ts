import type { NextResponse } from "next/server";
import { getJunctionManager } from "@/services/junction-manager";
import { handleRouteError, jsonOk, readJsonObject } from "@/app/api/_lib/http";
import { parseTelemetryPayload } from "@/app/api/_lib/validation";
import { auditEventView, junctionView } from "@/app/api/_lib/views";


/**
 * POST /api/telemetry/events — VEHICLE_ARRIVED / VEHICLE_CLEARED.
 *
 * 400 malformed payload · 404 unknown junction · 202 applied
 * 200 duplicate event_id (idempotent) or stale sequence_no (ignored safely)
 */
export async function POST(request: Request): Promise<NextResponse> {
  try {
    const body = await readJsonObject(request);
    const event = parseTelemetryPayload(body);

    const outcome = await getJunctionManager().submitTelemetry(event);

    return jsonOk(
      {
        status: outcome.status,
        event_id: event.eventId,
        junction_id: event.junctionId,
        junction: junctionView(outcome.snapshot),
        audit: outcome.auditEvents.map(auditEventView),
      },
      outcome.status === "APPLIED" ? 202 : 200,
    );
  } catch (error) {
    return handleRouteError(error);
  }
}

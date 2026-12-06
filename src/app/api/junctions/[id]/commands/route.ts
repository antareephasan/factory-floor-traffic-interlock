import type { NextResponse } from "next/server";
import { getJunctionManager } from "@/services/junction-manager";
import {
  handleRouteError,
  jsonOk,
  readJsonObject,
  readJunctionId,
} from "@/app/api/_lib/http";
import { parseCommandPayload } from "@/app/api/_lib/validation";
import { auditEventView, junctionView } from "@/app/api/_lib/views";


/**
 * POST /api/junctions/:id/commands
 *
 * Body: { "command_type": "MANUAL_GREEN_REQUEST", "direction": "NS",
 *         "duration_ms"?: 30000, "requested_by"?: "operator-1" }
 *       { "command_type": "RETURN_TO_AUTOMATIC" }
 *       { "command_type": "EMERGENCY", "direction": "EW", "reason"?: "..." }
 *
 * Clients submit intents only; the engine decides the safe clearance sequence.
 * 400 invalid input · 404 unknown junction · 409 conflicting command
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  try {
    const junctionId = await readJunctionId(context);
    const body = await readJsonObject(request);
    const command = parseCommandPayload(body);

    const outcome = await getJunctionManager().submitCommand(junctionId, command);

    return jsonOk(
      {
        status: outcome.status,
        command_type: command.type,
        junction: junctionView(outcome.snapshot),
        audit: outcome.auditEvents.map(auditEventView),
      },
      outcome.status === "APPLIED" ? 202 : 200,
    );
  } catch (error) {
    return handleRouteError(error);
  }
}

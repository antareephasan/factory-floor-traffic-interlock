import type { NextResponse } from "next/server";
import { getJunctionManager } from "@/services/junction-manager";
import { handleRouteError, jsonOk, readJsonObject } from "@/app/api/_lib/http";
import { parseControllerAckPayload } from "@/app/api/_lib/validation";
import { junctionView } from "@/app/api/_lib/views";


/**
 * POST /api/controller/ack — simulated PLC response.
 *
 * Body: { "junction_id": "junction-a", "response": "ACK" | "NACK" |
 *         "OFFLINE" | "DELAYED", "actual_signals"?: { "NS", "EW" },
 *         "delay_ms"?: 250, "reason"?: "..." }
 *
 * ACK applies the reported actual signals (and degrades on divergence);
 * NACK/OFFLINE fail safe immediately; DELAYED re-arms the ACK timeout.
 * `delay_ms` schedules the response with a non-blocking timer.
 */
export async function POST(request: Request): Promise<NextResponse> {
  try {
    const body = await readJsonObject(request);
    const { junctionId, request: ackRequest } = parseControllerAckPayload(body);

    const outcome = await getJunctionManager().submitControllerResponse(
      junctionId,
      ackRequest,
    );

    return jsonOk(
      {
        status: outcome.status,
        response: outcome.response,
        junction_id: junctionId,
        applies_at: outcome.appliesAt,
        junction: junctionView(outcome.snapshot),
      },
      outcome.status === "SCHEDULED" ? 202 : 200,
    );
  } catch (error) {
    return handleRouteError(error);
  }
}

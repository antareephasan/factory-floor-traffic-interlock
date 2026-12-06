import { connection, type NextResponse } from "next/server";
import { getJunctionManager } from "@/services/junction-manager";
import { handleRouteError, jsonOk, readJsonObject } from "@/app/api/_lib/http";
import { parseCreateJunctionPayload } from "@/app/api/_lib/validation";
import { junctionView } from "@/app/api/_lib/views";


/** GET /api/junctions — every junction snapshot for the operator console. */
export async function GET(): Promise<NextResponse> {
  // Live operator data: never prerendered/cached.
  await connection();

  try {
    const snapshots = await getJunctionManager().listJunctions();
    return jsonOk({
      junctions: snapshots.map(junctionView),
      count: snapshots.length,
    });
  } catch (error) {
    return handleRouteError(error);
  }
}

/**
 * POST /api/junctions — dynamically create a junction and its empty NS/EW
 * vehicle queues.
 *
 * Body: { "id": "junction-b", "name": "Junction B", "timings"?: {...} }
 * 201 created · 400 invalid input · 409 id or name already exists
 */
export async function POST(request: Request): Promise<NextResponse> {
  try {
    const body = await readJsonObject(request);
    const input = parseCreateJunctionPayload(body);

    const snapshot = await getJunctionManager().createJunction(input);

    return jsonOk({ junction: junctionView(snapshot) }, 201);
  } catch (error) {
    return handleRouteError(error);
  }
}

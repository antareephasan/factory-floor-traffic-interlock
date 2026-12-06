import { connection, type NextResponse } from "next/server";
import { getJunctionManager } from "@/services/junction-manager";
import {
  handleRouteError,
  jsonError,
  jsonOk,
  readJunctionId,
} from "@/app/api/_lib/http";
import { junctionView } from "@/app/api/_lib/views";


/** GET /api/junctions/:id — live snapshot: signals, phase, mode, queues. */
export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  await connection();

  try {
    const junctionId = await readJunctionId(context);
    const snapshot = await getJunctionManager().getJunction(junctionId);

    if (!snapshot) {
      return jsonError(404, "JUNCTION_NOT_FOUND", `Junction "${junctionId}" does not exist`, {
        junction_id: junctionId,
      });
    }

    return jsonOk({ junction: junctionView(snapshot) });
  } catch (error) {
    return handleRouteError(error);
  }
}

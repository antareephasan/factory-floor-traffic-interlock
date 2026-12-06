import { connection, type NextResponse } from "next/server";
import { getJunctionManager } from "@/services/junction-manager";
import { handleRouteError, jsonOk, readJunctionId } from "@/app/api/_lib/http";
import { parseHistoryFilters } from "@/app/api/_lib/validation";
import { auditLogView } from "@/app/api/_lib/views";


/**
 * GET /api/junctions/:id/history?event_type=&direction=&mode=&limit=&offset=
 * Append-only, newest-first audit log for one junction.
 */
export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  await connection();

  try {
    const junctionId = await readJunctionId(context);
    const url = new URL(request.url);
    const filters = parseHistoryFilters(url.searchParams);

    const logs = await getJunctionManager().getHistory(junctionId, filters);

    return jsonOk({
      junction_id: junctionId,
      filters: {
        event_type: filters.eventType ?? null,
        direction: filters.direction ?? null,
        mode: filters.mode ?? null,
        limit: filters.limit ?? 100,
        offset: filters.offset ?? 0,
      },
      count: logs.length,
      logs: logs.map(auditLogView),
    });
  } catch (error) {
    return handleRouteError(error);
  }
}

import { connection, type NextResponse } from "next/server";
import { jsonOk } from "@/app/api/_lib/http";
import { getMqttTransportStatus } from "@/services/mqtt-bridge";

/**
 * GET /api/transport — which transports the server currently supports.
 *
 * REST is always active. MQTT is optional and only reports a sanitized broker
 * label (protocol/host/port); credentials are never exposed.
 */
export async function GET(): Promise<NextResponse> {
  // Connection state is live and must never be cached.
  await connection();

  return jsonOk({
    rest: { active: true },
    mqtt: getMqttTransportStatus(),
  });
}

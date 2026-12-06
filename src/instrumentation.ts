/**
 * Next.js server-start hook.
 *
 * Runs once per Node process: recovers junctions left mid-clearance, expired
 * manual overrides and overdue controller ACKs before the first request is
 * served, then re-arms their timers. Finally it starts the optional MQTT
 * bridge when `MQTT_BROKER_URL` is configured; the REST API is unaffected.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  if (process.env.NEXT_PHASE === "phase-production-build") return;

  try {
    const { getJunctionManager } = await import("@/services/junction-manager");
    const report = await getJunctionManager().recoverJunctionsOnStartup();

    for (const record of report.recovered) {
      if (record.actions.length === 0) continue;
      console.log(
        `[recovery] ${record.junctionId} (${record.name}): ${record.actions.join(", ")}`,
      );
    }
    for (const failure of report.failures) {
      console.error(
        `[recovery] ${failure.junctionId} failed: ${failure.message}`,
      );
    }
    if (report.recovered.length > 0) {
      console.log(
        `[recovery] ${report.recovered.length} junction(s) inspected at startup.`,
      );
    }
  } catch (error) {
    // Never block boot on recovery; API requests will surface DB errors.
    console.error(
      "[recovery] startup recovery failed:",
      error instanceof Error ? error.message : error,
    );
  }

  // Optional MQTT transport. No-op when MQTT_BROKER_URL is unset; failures are
  // logged without blocking or crashing the server.
  try {
    const { startMqttBridge } = await import("@/services/mqtt-bridge");
    void startMqttBridge().catch((error: unknown) => {
      console.error(
        "[mqtt] bridge startup failed:",
        error instanceof Error ? error.message : error,
      );
    });
  } catch (error) {
    console.error(
      "[mqtt] bridge could not be loaded:",
      error instanceof Error ? error.message : error,
    );
  }
}

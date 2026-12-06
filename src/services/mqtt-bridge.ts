/**
 * Optional MQTT transport (bonus).
 *
 * Enabled only when `MQTT_BROKER_URL` is set. Telemetry and operator commands
 * arriving over MQTT are parsed with the exact same validators as the REST API
 * and routed through `JunctionManager`, so they receive the same per-junction
 * serialization, deduplication, sequence checks, safety invariants and audit
 * persistence as HTTP traffic. The REST API stays active regardless.
 *
 * Failures (invalid JSON, validation errors, conflicts, broker disconnects) are
 * logged and never crash the bridge or the server.
 */

import type { MqttClient } from "mqtt";
import { HttpError } from "@/app/api/_lib/errors";
import {
  parseCommandPayload,
  parseTelemetryPayload,
} from "@/app/api/_lib/validation";
import { junctionView } from "@/app/api/_lib/views";
import type { JunctionSnapshot } from "@/db/repository";
import { getJunctionManager } from "./junction-manager";

export const DEFAULT_TOPIC_PREFIX = "factory-interlock";
const TELEMETRY_SUFFIX = "telemetry/events";
const COMMANDS_SUFFIX = "junctions/+/commands";
const LOG_PREFIX = "[mqtt]";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
export interface MqttBridgeConfig {
  brokerUrl: string;
  topicPrefix: string;
  username?: string;
  password?: string;
}

function optionalEnv(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value === undefined || value === "" ? undefined : value;
}

function normalizeTopicPrefix(raw: string | undefined): string {
  if (raw === undefined) return DEFAULT_TOPIC_PREFIX;
  const trimmed = raw.replace(/^\/+|\/+$/g, "");
  return trimmed === "" ? DEFAULT_TOPIC_PREFIX : trimmed;
}

/**
 * Reads MQTT settings from the environment. Returns null when the bridge is
 * disabled (no broker URL), so startup stays a clean no-op.
 */
export function readMqttBridgeConfig(): MqttBridgeConfig | null {
  const brokerUrl = optionalEnv("MQTT_BROKER_URL");
  if (brokerUrl === undefined) return null;

  const username = optionalEnv("MQTT_USERNAME");
  const password = optionalEnv("MQTT_PASSWORD");

  return {
    brokerUrl,
    topicPrefix: normalizeTopicPrefix(optionalEnv("MQTT_TOPIC_PREFIX")),
    ...(username === undefined ? {} : { username }),
    ...(password === undefined ? {} : { password }),
  };
}

export function mqttTopics(prefix: string): {
  telemetry: string;
  commands: string;
} {
  return {
    telemetry: `${prefix}/${TELEMETRY_SUFFIX}`,
    commands: `${prefix}/${COMMANDS_SUFFIX}`,
  };
}

// ---------------------------------------------------------------------------
// Transport status (safe for the operator console)
// ---------------------------------------------------------------------------
export type MqttConnectionStatus =
  | "disabled"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "offline";

type ActiveMqttConnectionStatus = Exclude<MqttConnectionStatus, "disabled">;

export interface MqttTransportStatus {
  /** True when MQTT_BROKER_URL is configured. The REST API is always active. */
  enabled: boolean;
  status: MqttConnectionStatus;
  /** Broker protocol/host/port only — never credentials. */
  broker: string | null;
  topic_prefix: string | null;
}

/**
 * Reduces the configured broker URL to a display label, dropping credentials,
 * query strings and fragments so `MQTT_USERNAME`/`MQTT_PASSWORD` cannot leak
 * through the status API.
 */
function safeBrokerLabel(brokerUrl: string): string {
  try {
    const url = new URL(brokerUrl);
    const host = url.host === "" ? url.hostname : url.host;
    if (host === "") return "(configured broker)";
    return `${url.protocol}//${host}`;
  } catch {
    return "(configured broker)";
  }
}

// ---------------------------------------------------------------------------
// Handle / singleton
// ---------------------------------------------------------------------------
export interface MqttBridgeHandle {
  readonly brokerUrl: string;
  readonly topicPrefix: string;
  stop(): void;
}

interface BridgeRuntime {
  client: MqttClient;
  config: MqttBridgeConfig;
  unsubscribeState: () => void;
}

const globalForBridge = globalThis as typeof globalThis & {
  factoryMqttBridge?: BridgeRuntime;
  factoryMqttStatus?: ActiveMqttConnectionStatus;
};

function setMqttStatus(status: ActiveMqttConnectionStatus): void {
  globalForBridge.factoryMqttStatus = status;
}

/**
 * Read-only transport summary for the console. Returns `disabled` when no
 * broker URL is configured; otherwise the last observed connection state.
 */
export function getMqttTransportStatus(): MqttTransportStatus {
  const config = readMqttBridgeConfig();

  if (!config) {
    return {
      enabled: false,
      status: "disabled",
      broker: null,
      topic_prefix: null,
    };
  }

  return {
    enabled: true,
    status: globalForBridge.factoryMqttStatus ?? "connecting",
    broker: safeBrokerLabel(config.brokerUrl),
    topic_prefix: config.topicPrefix,
  };
}

function toHandle(runtime: BridgeRuntime): MqttBridgeHandle {
  return {
    brokerUrl: runtime.config.brokerUrl,
    topicPrefix: runtime.config.topicPrefix,
    stop: stopMqttBridge,
  };
}

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------
/**
 * Connects to the broker and starts consuming topics. Never throws: broker or
 * package problems are logged and the rest of the server continues normally.
 * Resolves as soon as the connection attempt has been initiated (it does not
 * wait for the broker), so it cannot block server boot.
 */
export async function startMqttBridge(): Promise<MqttBridgeHandle | null> {
  const existing = globalForBridge.factoryMqttBridge;
  if (existing) return toHandle(existing);

  const config = readMqttBridgeConfig();
  if (!config) return null;

  setMqttStatus("connecting");

  let connect: typeof import("mqtt").connect;
  try {
    ({ connect } = await import("mqtt"));
  } catch (error) {
    setMqttStatus("offline");
    console.error(
      `${LOG_PREFIX} mqtt package could not be loaded; bridge disabled:`,
      error instanceof Error ? error.message : error,
    );
    return null;
  }

  const client = connect(config.brokerUrl, {
    ...(config.username === undefined ? {} : { username: config.username }),
    ...(config.password === undefined ? {} : { password: config.password }),
    reconnectPeriod: 2_000,
    connectTimeout: 10_000,
    clean: true,
  });

  const topics = mqttTopics(config.topicPrefix);
  const manager = getJunctionManager();

  const unsubscribeState = manager.onStateCommitted((snapshot) => {
    publishSnapshot(client, config.topicPrefix, snapshot);
  });

  client.on("connect", () => {
    setMqttStatus("connected");
    console.log(
      `${LOG_PREFIX} connected to ${config.brokerUrl} (prefix "${config.topicPrefix}")`,
    );
    client.subscribe(
      { [topics.telemetry]: { qos: 0 }, [topics.commands]: { qos: 0 } },
      (error) => {
        if (error) {
          console.error(`${LOG_PREFIX} subscribe failed:`, error.message);
          return;
        }
        console.log(
          `${LOG_PREFIX} subscribed to ${topics.telemetry} and ${topics.commands}`,
        );
      },
    );
    void publishCurrentStates(client, config.topicPrefix);
  });

  client.on("reconnect", () => {
    setMqttStatus("reconnecting");
    console.log(`${LOG_PREFIX} reconnecting to ${config.brokerUrl}…`);
  });

  client.on("offline", () => {
    setMqttStatus("offline");
    console.warn(`${LOG_PREFIX} broker offline; MQTT ingestion paused until reconnect.`);
  });

  client.on("close", () => {
    setMqttStatus("offline");
    console.warn(`${LOG_PREFIX} connection closed.`);
  });

  client.on("error", (error) => {
    // mqtt.Client emits errors for DNS/TLS/auth failures; log and keep the
    // server and reconnect loop alive.
    console.error(`${LOG_PREFIX} connection error:`, error.message);
  });

  client.on("end", () => {
    console.log(`${LOG_PREFIX} client ended.`);
  });

  client.on("message", (topic, payload) => {
    void handleMessage(topic, payload, config).catch((error: unknown) => {
      logFailure(topic, error);
    });
  });

  const runtime: BridgeRuntime = { client, config, unsubscribeState };
  globalForBridge.factoryMqttBridge = runtime;

  return toHandle(runtime);
}

/** Ends the MQTT connection and unregisters the state observer. */
export function stopMqttBridge(): void {
  const runtime = globalForBridge.factoryMqttBridge;
  if (!runtime) return;

  delete globalForBridge.factoryMqttBridge;
  setMqttStatus("offline");
  runtime.unsubscribeState();
  runtime.client.removeAllListeners();
  runtime.client.end(true);
}

// ---------------------------------------------------------------------------
// Inbound messages
// ---------------------------------------------------------------------------
type JsonObject = Record<string, unknown>;

function parseJsonObject(payload: Buffer, topic: string): JsonObject | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload.toString("utf8"));
  } catch {
    console.warn(`${LOG_PREFIX} ignoring invalid JSON on ${topic}.`);
    return null;
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    console.warn(`${LOG_PREFIX} ignoring non-object payload on ${topic}.`);
    return null;
  }
  return parsed as JsonObject;
}

async function handleMessage(
  topic: string,
  payload: Buffer,
  config: MqttBridgeConfig,
): Promise<void> {
  const topics = mqttTopics(config.topicPrefix);

  if (topic === topics.telemetry) {
    const body = parseJsonObject(payload, topic);
    if (body) await handleTelemetry(topic, body);
    return;
  }

  const commandPrefix = `${config.topicPrefix}/junctions/`;
  const commandSuffix = "/commands";
  if (topic.startsWith(commandPrefix) && topic.endsWith(commandSuffix)) {
    const junctionId = topic.slice(
      commandPrefix.length,
      topic.length - commandSuffix.length,
    );
    if (junctionId === "" || junctionId.includes("/")) {
      console.warn(`${LOG_PREFIX} ignoring malformed command topic ${topic}.`);
      return;
    }
    const body = parseJsonObject(payload, topic);
    if (body) await handleCommand(topic, junctionId, body);
    return;
  }

  // Not one of our topics; ignore silently.
}

async function handleTelemetry(topic: string, body: JsonObject): Promise<void> {
  try {
    const event = parseTelemetryPayload(body);
    const outcome = await getJunctionManager().submitTelemetry(event);
    console.log(
      `${LOG_PREFIX} telemetry ${event.eventId} (${event.junctionId}) ${outcome.status}.`,
    );
  } catch (error) {
    logFailure(topic, error);
  }
}

async function handleCommand(
  topic: string,
  junctionId: string,
  body: JsonObject,
): Promise<void> {
  try {
    // Topic is the source of truth for the target junction. A conflicting
    // junction_id in the payload is rejected rather than silently rerouted.
    const payloadJunctionId = body.junction_id;
    if (payloadJunctionId !== undefined && payloadJunctionId !== null) {
      if (typeof payloadJunctionId !== "string") {
        throw new HttpError(
          400,
          "INVALID_PAYLOAD",
          "junction_id must be a string when provided.",
          { field: "junction_id" },
        );
      }
      const trimmed = payloadJunctionId.trim();
      if (trimmed !== "" && trimmed !== junctionId) {
        throw new HttpError(
          400,
          "JUNCTION_MISMATCH",
          `Payload junction_id "${trimmed}" does not match topic junction "${junctionId}".`,
          { field: "junction_id", junction_id: junctionId },
        );
      }
    }

    // Fill in the topic junction when the payload omits it, then validate with
    // the same parser used by POST /api/junctions/:id/commands.
    const command = parseCommandPayload({ ...body, junction_id: junctionId });
    const outcome = await getJunctionManager().submitCommand(junctionId, command);
    console.log(
      `${LOG_PREFIX} command ${command.type} (${junctionId}) ${outcome.status}.`,
    );
  } catch (error) {
    logFailure(topic, error);
  }
}

function logFailure(topic: string, error: unknown): void {
  const name =
    typeof error === "object" && error !== null && "name" in error
      ? String((error as { name?: unknown }).name)
      : "";

  if (error instanceof HttpError || name === "HttpError") {
    const httpError = error as HttpError;
    console.warn(
      `${LOG_PREFIX} rejected message on ${topic}: ${httpError.code} — ${httpError.message}`,
    );
    return;
  }

  if (name === "JunctionNotFoundError" || name === "CommandConflictError") {
    const code = (error as { code?: unknown }).code;
    console.warn(
      `${LOG_PREFIX} rejected message on ${topic}: ${
        typeof code === "string" ? code : name
      } — ${error instanceof Error ? error.message : "unknown error"}`,
    );
    return;
  }

  console.error(
    `${LOG_PREFIX} failed to process message on ${topic}:`,
    error instanceof Error ? error.message : error,
  );
}

// ---------------------------------------------------------------------------
// Outbound state snapshots
// ---------------------------------------------------------------------------
function stateTopic(prefix: string, junctionId: string): string {
  return `${prefix}/junctions/${junctionId}/state`;
}

function publishSnapshot(
  client: MqttClient,
  prefix: string,
  snapshot: JunctionSnapshot,
): void {
  if (!client.connected) return;

  let payload: string;
  try {
    payload = JSON.stringify(junctionView(snapshot));
  } catch (error) {
    console.error(
      `${LOG_PREFIX} could not serialize state for ${snapshot.junctionId}:`,
      error instanceof Error ? error.message : error,
    );
    return;
  }

  client.publish(
    stateTopic(prefix, snapshot.junctionId),
    payload,
    { qos: 0, retain: true },
    (error) => {
      if (error) {
        console.warn(
          `${LOG_PREFIX} state publish failed for ${snapshot.junctionId}:`,
          error.message,
        );
      }
    },
  );
}

/** Publishes the last known state of every junction after (re)connecting. */
async function publishCurrentStates(
  client: MqttClient,
  prefix: string,
): Promise<void> {
  try {
    const snapshots = await getJunctionManager().listJunctions();
    for (const snapshot of snapshots) {
      publishSnapshot(client, prefix, snapshot);
    }
  } catch (error) {
    // Usually means the database is unavailable at boot; state is published
    // again as soon as the next mutation commits.
    console.warn(
      `${LOG_PREFIX} could not publish initial junction states:`,
      error instanceof Error ? error.message : error,
    );
  }
}

/**
 * PostgreSQL repository for junction snapshots, queues, processed telemetry
 * events and the append-only audit log.
 *
 * The domain engine owns all state transitions; this module only translates
 * between `JunctionState` and rows, and guarantees that one mutation is
 * committed atomically (state + queues + audit + event dedupe).
 */

import type { PoolClient, QueryResultRow } from "pg";
import { pool } from "./pool";
import {
  ALL_RED_SIGNALS,
  DIRECTIONS,
  PHASES,
  VEHICLE_TYPES,
  createEmptyQueues,
  type AuditEvent,
  type ControllerStatus,
  type Direction,
  type JunctionState,
  type Mode,
  type Phase,
  type QueueEntry,
  type SignalMap,
  type TimingConfig,
  type VehicleType,
} from "@/domain/types";
import { isSignalState } from "@/domain/invariants";

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------
export class JunctionNotFoundError extends Error {
  readonly junctionId: string;

  constructor(junctionId: string) {
    super(`Junction "${junctionId}" does not exist`);
    this.name = "JunctionNotFoundError";
    this.junctionId = junctionId;
  }
}

export class JunctionAlreadyExistsError extends Error {
  constructor(junctionId: string) {
    super(`Junction "${junctionId}" already exists`);
    this.name = "JunctionAlreadyExistsError";
  }
}

export class RepositoryDataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RepositoryDataError";
  }
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------
export interface JunctionSnapshot {
  junctionId: string;
  name: string;
  state: JunctionState;
  /** Per-junction timing overrides stored with the junction. */
  timings: Partial<TimingConfig>;
  createdAt: string;
  updatedAt: string;
}

export interface CreateJunctionInput {
  id: string;
  name: string;
  timings?: Partial<TimingConfig>;
}

export interface ProcessedEventRecord {
  eventId: string;
  junctionId: string;
  sequenceNo: number;
  eventType: string;
  vehicleId?: string | null;
  vehicleType?: VehicleType | null;
  direction?: Direction | null;
  payload?: Record<string, unknown>;
}

export interface AuditLogFilters {
  eventType?: string;
  direction?: Direction;
  mode?: Mode;
  limit?: number;
  offset?: number;
}

export interface AuditLogEntry {
  id: number;
  junctionId: string;
  eventType: string;
  mode: Mode | null;
  direction: Direction | null;
  details: Record<string, unknown>;
  createdAt: string;
}

export interface SaveJunctionStateOptions {
  /** Audit rows written in the same transaction as the state update. */
  auditEvents?: readonly AuditEvent[];
  /**
   * When supplied, deduplication and the state write share one transaction.
   * Returns false (and writes nothing) if the event_id already exists.
   */
  processedEvent?: ProcessedEventRecord;
  timings?: Partial<TimingConfig>;
}

export interface RecoveryCandidate {
  junctionId: string;
  name: string;
  currentPhase: Phase;
  targetPhase: Phase | null;
  transitionEnded: boolean;
  manualOverrideExpired: boolean;
  ackTimedOut: boolean;
}

// ---------------------------------------------------------------------------
// Row mapping helpers
// ---------------------------------------------------------------------------
interface JunctionRow extends QueryResultRow {
  id: string;
  name: string;
  active_mode: Mode;
  current_phase: Phase;
  target_phase: Phase | null;
  desired_signals: unknown;
  actual_signals: unknown;
  controller_status: ControllerStatus;
  last_sequence_no: string | number;
  manual_override_direction: Direction | null;
  manual_override_expires_at: Date | null;
  transition_ends_at: Date | null;
  pending_ack_deadline_at: Date | null;
  timing_config: unknown;
  created_at: Date;
  updated_at: Date;
}

interface QueueRow extends QueryResultRow {
  direction: Direction;
  vehicle_type: VehicleType;
  count: number | string;
  oldest_arrival_at: Date | null;
}

interface AuditRow extends QueryResultRow {
  id: string | number;
  junction_id: string;
  event_type: string;
  mode: Mode | null;
  direction: Direction | null;
  details_json: unknown;
  created_at: Date;
}

function toMs(value: Date | null): number | null {
  return value === null ? null : value.getTime();
}

function toIso(value: Date): string {
  return value.toISOString();
}

function parseSignalMap(value: unknown, column: string): SignalMap {
  if (typeof value !== "object" || value === null) {
    throw new RepositoryDataError(`junctions.${column} is not a JSON object`);
  }

  const record = value as Record<string, unknown>;
  const ns = record.NS;
  const ew = record.EW;
  if (!isSignalState(ns) || !isSignalState(ew)) {
    throw new RepositoryDataError(
      `junctions.${column} must contain NS and EW signal states`,
    );
  }
  return { NS: ns, EW: ew };
}

function parseTimings(value: unknown): Partial<TimingConfig> {
  if (typeof value !== "object" || value === null) return {};

  const record = value as Record<string, unknown>;
  const timings: Partial<TimingConfig> = {};
  for (const key of [
    "yellowDurationMs",
    "allRedDurationMs",
    "clearanceScale",
    "ackTimeoutMs",
    "manualOverrideDefaultTtlMs",
  ] as const) {
    const candidate = record[key];
    if (typeof candidate === "number" && Number.isFinite(candidate)) {
      timings[key] = candidate;
    }
  }
  return timings;
}

function isPhase(value: unknown): value is Phase {
  return typeof value === "string" && (PHASES as readonly string[]).includes(value);
}

function requirePhase(value: unknown, column: string): Phase {
  if (!isPhase(value)) {
    throw new RepositoryDataError(`junctions.${column} has an unknown phase`);
  }
  return value;
}

function rowToState(row: JunctionRow, queues: QueueEntry[]): JunctionState {
  return {
    junctionId: row.id,
    mode: row.active_mode,
    controllerStatus: row.controller_status,
    desiredSignals: parseSignalMap(row.desired_signals, "desired_signals"),
    actualSignals: parseSignalMap(row.actual_signals, "actual_signals"),
    currentPhase: requirePhase(row.current_phase, "current_phase"),
    targetPhase:
      row.target_phase === null ? null : requirePhase(row.target_phase, "target_phase"),
    transitionEndsAtMs: toMs(row.transition_ends_at),
    manualOverrideDirection: row.manual_override_direction,
    manualOverrideExpiresAtMs: toMs(row.manual_override_expires_at),
    lastSequenceNo: Number(row.last_sequence_no),
    queues,
    pendingAckDeadlineMs: toMs(row.pending_ack_deadline_at),
  };
}

function rowToSnapshot(row: JunctionRow, queues: QueueEntry[]): JunctionSnapshot {
  return {
    junctionId: row.id,
    name: row.name,
    state: rowToState(row, queues),
    timings: parseTimings(row.timing_config),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function mergeQueues(rows: readonly QueueRow[]): QueueEntry[] {
  const entries = createEmptyQueues();

  for (const row of rows) {
    const existing = entries.find(
      (entry) =>
        entry.direction === row.direction &&
        entry.vehicleType === row.vehicle_type,
    );
    const count = Math.max(0, Number(row.count));
    const oldestArrivalMs = toMs(row.oldest_arrival_at);

    if (existing) {
      existing.count = count;
      existing.oldestArrivalMs = count === 0 ? null : oldestArrivalMs;
    } else if (DIRECTIONS.includes(row.direction) && VEHICLE_TYPES.includes(row.vehicle_type)) {
      entries.push({
        direction: row.direction,
        vehicleType: row.vehicle_type,
        count,
        oldestArrivalMs: count === 0 ? null : oldestArrivalMs,
      });
    }
  }

  return entries;
}

function rowToAuditLog(row: AuditRow): AuditLogEntry {
  return {
    id: Number(row.id),
    junctionId: row.junction_id,
    eventType: row.event_type,
    mode: row.mode,
    direction: row.direction,
    details:
      typeof row.details_json === "object" && row.details_json !== null
        ? (row.details_json as Record<string, unknown>)
        : {},
    createdAt: row.created_at.toISOString(),
  };
}

function emptySignalMap(): SignalMap {
  return { ...ALL_RED_SIGNALS };
}

// ---------------------------------------------------------------------------
// Transactions
// ---------------------------------------------------------------------------
async function withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Keep the original error; a failed rollback will surface via the pool.
    }
    throw error;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------
async function readQueues(
  client: Pick<PoolClient, "query">,
  junctionId: string,
): Promise<QueueEntry[]> {
  const result = await client.query<QueueRow>(
    `SELECT direction, vehicle_type, count, oldest_arrival_at
       FROM junction_queues
      WHERE junction_id = $1
      ORDER BY direction, vehicle_type`,
    [junctionId],
  );
  return mergeQueues(result.rows);
}

/** Loads one junction snapshot (state + queues), or null when unknown. */
export async function loadJunction(
  junctionId: string,
): Promise<JunctionSnapshot | null> {
  const junctionResult = await pool.query<JunctionRow>(
    `SELECT * FROM junctions WHERE id = $1`,
    [junctionId],
  );
  const row = junctionResult.rows[0];
  if (!row) return null;

  const queues = await readQueues(pool, junctionId);
  return rowToSnapshot(row, queues);
}

/** Loads every junction snapshot, ordered by creation time. */
export async function listJunctions(): Promise<JunctionSnapshot[]> {
  const junctionResult = await pool.query<JunctionRow>(
    `SELECT * FROM junctions ORDER BY created_at ASC, id ASC`,
  );
  if (junctionResult.rows.length === 0) return [];

  const queueResult = await pool.query<QueueRow & { junction_id: string }>(
    `SELECT junction_id, direction, vehicle_type, count, oldest_arrival_at
       FROM junction_queues
      ORDER BY junction_id, direction, vehicle_type`,
  );

  const queuesByJunction = new Map<string, QueueRow[]>();
  for (const row of queueResult.rows) {
    const list = queuesByJunction.get(row.junction_id) ?? [];
    list.push(row);
    queuesByJunction.set(row.junction_id, list);
  }

  return junctionResult.rows.map((row) =>
    rowToSnapshot(row, mergeQueues(queuesByJunction.get(row.id) ?? [])),
  );
}

/** True when an event_id has already been applied for any junction. */
export async function isEventProcessed(eventId: string): Promise<boolean> {
  const result = await pool.query(
    `SELECT 1 FROM processed_events WHERE event_id = $1`,
    [eventId],
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * Junctions that were left mid-clearance, hold an expired manual override, or
 * have an overdue ACK deadline. Used by `recoverJunctionsOnStartup()`.
 */
export async function listRecoveryCandidates(): Promise<RecoveryCandidate[]> {
  const result = await pool.query<
    QueryResultRow & {
      id: string;
      name: string;
      current_phase: Phase;
      target_phase: Phase | null;
      transition_ended: boolean;
      manual_override_expired: boolean;
      ack_timed_out: boolean;
    }
  >(
    `SELECT
        id,
        name,
        current_phase,
        target_phase,
        COALESCE(transition_ends_at <= NOW(), FALSE) AS transition_ended,
        COALESCE(manual_override_expires_at <= NOW(), FALSE) AS manual_override_expired,
        COALESCE(pending_ack_deadline_at <= NOW(), FALSE) AS ack_timed_out
       FROM junctions
      WHERE current_phase IN ('YELLOW', 'ALL_RED')
         OR target_phase IS NOT NULL
         OR transition_ends_at IS NOT NULL
         OR manual_override_expires_at IS NOT NULL
         OR pending_ack_deadline_at IS NOT NULL
      ORDER BY created_at ASC, id ASC`,
  );

  return result.rows.map((row) => ({
    junctionId: row.id,
    name: row.name,
    currentPhase: row.current_phase,
    targetPhase: row.target_phase,
    transitionEnded: row.transition_ended,
    manualOverrideExpired: row.manual_override_expired,
    ackTimedOut: row.ack_timed_out,
  }));
}

// ---------------------------------------------------------------------------
// Audit log
// ---------------------------------------------------------------------------
/** Appends audit rows in their own transaction (immutable, append-only). */
export async function recordAuditEvents(
  junctionId: string,
  events: readonly AuditEvent[],
): Promise<void> {
  if (events.length === 0) return;

  await withTransaction((client) =>
    insertAuditRows(client, junctionId, events),
  );
}

/** Filterable, newest-first audit history for one junction. */
export async function queryAuditLogs(
  junctionId: string,
  filters: AuditLogFilters = {},
): Promise<AuditLogEntry[]> {
  const limit = Math.min(Math.max(filters.limit ?? 100, 1), 500);
  const offset = Math.max(filters.offset ?? 0, 0);

  const result = await pool.query<AuditRow>(
    `SELECT id, junction_id, event_type, mode, direction, details_json, created_at
       FROM audit_logs
      WHERE junction_id = $1
        AND ($2::text IS NULL OR event_type = $2)
        AND ($3::text IS NULL OR direction = $3)
        AND ($4::text IS NULL OR mode = $4)
      ORDER BY created_at DESC, id DESC
      LIMIT $5 OFFSET $6`,
    [
      junctionId,
      filters.eventType ?? null,
      filters.direction ?? null,
      filters.mode ?? null,
      limit,
      offset,
    ],
  );

  return result.rows.map(rowToAuditLog);
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------
/**
 * Persists a full snapshot: the junction row, its queue counters, the audit
 * rows emitted by the engine, and (optionally) the processed telemetry event —
 * all in one transaction.
 *
 * @returns false when `processedEvent` is a duplicate; nothing is written then.
 */
export async function saveJunctionState(
  state: JunctionState,
  options: SaveJunctionStateOptions = {},
): Promise<boolean> {
  return withTransaction(async (client) => {
    if (options.processedEvent) {
      const event = options.processedEvent;
      const inserted = await client.query(
        `INSERT INTO processed_events
           (event_id, junction_id, sequence_no, event_type, vehicle_id, vehicle_type, direction, payload_json)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
         ON CONFLICT (event_id) DO NOTHING
         RETURNING event_id`,
        [
          event.eventId,
          event.junctionId,
          event.sequenceNo,
          event.eventType,
          event.vehicleId ?? null,
          event.vehicleType ?? null,
          event.direction ?? null,
          JSON.stringify(event.payload ?? {}),
        ],
      );
      if ((inserted.rowCount ?? 0) === 0) return false;
    }

    const updated = await client.query(
      `UPDATE junctions SET
         active_mode = $2,
         current_phase = $3,
         target_phase = $4,
         desired_signals = $5::jsonb,
         actual_signals = $6::jsonb,
         controller_status = $7,
         last_sequence_no = $8,
         manual_override_direction = $9,
         manual_override_expires_at = $10,
         transition_started_at = CASE
           WHEN $11::timestamptz IS NULL THEN NULL
           ELSE COALESCE(transition_started_at, NOW())
         END,
         transition_ends_at = $11,
         pending_ack_deadline_at = $12,
         timing_config = $13::jsonb
       WHERE id = $1
       RETURNING id`,
      [
        state.junctionId,
        state.mode,
        state.currentPhase,
        state.targetPhase,
        JSON.stringify(state.desiredSignals),
        JSON.stringify(state.actualSignals),
        state.controllerStatus,
        state.lastSequenceNo,
        state.manualOverrideDirection,
        msToDate(state.manualOverrideExpiresAtMs),
        msToDate(state.transitionEndsAtMs),
        msToDate(state.pendingAckDeadlineMs),
        JSON.stringify(options.timings ?? {}),
      ],
    );

    if ((updated.rowCount ?? 0) === 0) {
      throw new JunctionNotFoundError(state.junctionId);
    }

    await upsertQueues(client, state);

    if (options.auditEvents && options.auditEvents.length > 0) {
      await insertAuditRows(client, state.junctionId, options.auditEvents);
    }

    return true;
  });
}

function msToDate(ms: number | null): Date | null {
  return ms === null ? null : new Date(ms);
}

async function upsertQueues(
  client: PoolClient,
  state: JunctionState,
): Promise<void> {
  if (state.queues.length === 0) return;

  const values: unknown[] = [];
  const placeholders = state.queues.map((entry, index) => {
    const base = index * 5;
    values.push(
      state.junctionId,
      entry.direction,
      entry.vehicleType,
      Math.max(0, Math.trunc(entry.count)),
      msToDate(entry.count > 0 ? entry.oldestArrivalMs : null),
    );
    return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5})`;
  });

  await client.query(
    `INSERT INTO junction_queues
       (junction_id, direction, vehicle_type, count, oldest_arrival_at)
     VALUES ${placeholders}
     ON CONFLICT (junction_id, direction, vehicle_type)
     DO UPDATE SET
       count = EXCLUDED.count,
       oldest_arrival_at = EXCLUDED.oldest_arrival_at`,
    values,
  );
}

async function insertAuditRows(
  client: PoolClient,
  junctionId: string,
  events: readonly AuditEvent[],
): Promise<void> {
  const values: unknown[] = [];
  const placeholders = events.map((event, index) => {
    const base = index * 6;
    values.push(
      junctionId,
      event.type,
      auditMode(event),
      auditDirection(event),
      JSON.stringify(event.details),
      new Date(event.atMs),
    );
    return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}::jsonb, $${base + 6})`;
  });

  await client.query(
    `INSERT INTO audit_logs
       (junction_id, event_type, mode, direction, details_json, created_at)
     VALUES ${placeholders}`,
    values,
  );
}

const AUDIT_MODES: readonly unknown[] = ["AUTOMATIC", "MANUAL", "EMERGENCY", "DEGRADED"];

function auditMode(event: AuditEvent): Mode | null {
  const candidate = event.details.mode ?? event.details.to ?? event.details.toMode;
  return typeof candidate === "string" && AUDIT_MODES.includes(candidate)
    ? (candidate as Mode)
    : null;
}

function auditDirection(event: AuditEvent): Direction | null {
  const candidate = event.details.direction ?? event.details.toDirection;
  return candidate === "NS" || candidate === "EW" ? candidate : null;
}

/**
 * Creates a junction and its 8 empty (NS/EW x 4 vehicle types) queue rows.
 * Throws `JunctionAlreadyExistsError` when the id or name is taken.
 */
export async function createJunction(
  input: CreateJunctionInput,
): Promise<JunctionSnapshot> {
  const existing = await pool.query<{ id: string; name: string }>(
    `SELECT id, name FROM junctions WHERE id = $1 OR name = $2`,
    [input.id, input.name],
  );
  if ((existing.rowCount ?? 0) > 0) {
    const match = existing.rows[0];
    throw new JunctionAlreadyExistsError(
      match.id === input.id ? `id ${input.id}` : `name "${match.name}"`,
    );
  }

  return withTransaction(async (client) => {
    await client.query(
      `INSERT INTO junctions (id, name, timing_config)
       VALUES ($1, $2, $3::jsonb)`,
      [input.id, input.name, JSON.stringify(input.timings ?? {})],
    );

    await upsertQueues(client, {
      ...createEmptyState(input.id),
      queues: createEmptyQueues(),
    });

    const junctionResult = await client.query<JunctionRow>(
      `SELECT * FROM junctions WHERE id = $1`,
      [input.id],
    );
    const row = junctionResult.rows[0];
    if (!row) throw new JunctionNotFoundError(input.id);

    const queues = await readQueues(client, input.id);
    return rowToSnapshot(row, queues);
  }).catch((error: unknown) => {
    // A concurrent create can still lose the unique-index race.
    if (isUniqueViolation(error)) {
      throw new JunctionAlreadyExistsError(`id ${input.id}`);
    }
    throw error;
  });
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "23505"
  );
}

function createEmptyState(junctionId: string): JunctionState {
  return {
    junctionId,
    mode: "AUTOMATIC",
    controllerStatus: "ONLINE",
    desiredSignals: emptySignalMap(),
    actualSignals: emptySignalMap(),
    currentPhase: "ALL_RED",
    targetPhase: null,
    transitionEndsAtMs: null,
    manualOverrideDirection: null,
    manualOverrideExpiresAtMs: null,
    lastSequenceNo: 0,
    queues: createEmptyQueues(),
    pendingAckDeadlineMs: null,
  };
}

/** Updates only the stored timing overrides for a junction. */
export async function updateJunctionTimings(
  junctionId: string,
  timings: Partial<TimingConfig>,
): Promise<void> {
  const result = await pool.query(
    `UPDATE junctions SET timing_config = $2::jsonb WHERE id = $1`,
    [junctionId, JSON.stringify(timings)],
  );
  if ((result.rowCount ?? 0) === 0) throw new JunctionNotFoundError(junctionId);
}

/** The default junction id seeded by `seed.ts`. */
export const DEFAULT_JUNCTION_ID = "junction-a";

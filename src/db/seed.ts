import { access, readFile } from "node:fs/promises";
import path from "node:path";
import type { Pool, PoolClient } from "pg";
import { closePool, getPool } from "./pool";

const SCHEMA_FILENAME = "schema.sql";

const DEFAULT_JUNCTION = {
  id: "junction-a",
  name: "Junction A",
} as const;

const DIRECTIONS = ["NS", "EW"] as const;

// Highest to lowest priority; each queue starts empty.
const VEHICLE_TYPES = [
  "EMERGENCY",
  "TRUCK",
  "FORKLIFT",
  "EMPLOYEE_VEHICLE",
] as const;

type Direction = (typeof DIRECTIONS)[number];
type VehicleType = (typeof VEHICLE_TYPES)[number];

async function resolveSchemaPath(): Promise<string> {
  const candidates = [
    path.resolve(process.cwd(), "src/db", SCHEMA_FILENAME),
    // Fallback for execution from a different cwd (e.g. compiled output).
    path.resolve(typeof __dirname === "string" ? __dirname : ".", SCHEMA_FILENAME),
  ];

  for (const candidate of candidates) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      // Try the next candidate.
    }
  }

  throw new Error(
    `Unable to locate ${SCHEMA_FILENAME}. Looked in: ${candidates.join(", ")}`,
  );
}

/**
 * Session-scoped advisory lock key guarding schema application.
 *
 * Every process that boots (e.g. several Railway replicas at once) tries to
 * apply the schema, and some DDL statements (DROP TRIGGER / ADD CONSTRAINT)
 * are not safe to run concurrently. The lock serializes them; it is released
 * automatically when the transaction commits or rolls back.
 */
const SCHEMA_LOCK_KEY = 847_255_301;

/** Applies schema.sql atomically. DDL is idempotent, so reruns are safe. */
async function applySchema(pool: Pool): Promise<void> {
  const schemaPath = await resolveSchemaPath();
  const sql = await readFile(schemaPath, "utf8");

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1)", [SCHEMA_LOCK_KEY]);
    await client.query(sql);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Inserts the default junction and its empty queue rows.
 * `ON CONFLICT DO NOTHING` guarantees reruns never duplicate rows or reset
 * live state (mode, signals, counters, timestamps are all left untouched).
 */
async function seedDefaults(client: PoolClient): Promise<{
  junctionInserted: number;
  queuesInserted: number;
}> {
  const junctionResult = await client.query(
    `INSERT INTO junctions (id, name)
     VALUES ($1, $2)
     ON CONFLICT (id) DO NOTHING`,
    [DEFAULT_JUNCTION.id, DEFAULT_JUNCTION.name],
  );

  const queueRows: Array<[string, Direction, VehicleType]> = DIRECTIONS.flatMap(
    (direction) =>
      VEHICLE_TYPES.map((vehicleType): [string, Direction, VehicleType] => [
        DEFAULT_JUNCTION.id,
        direction,
        vehicleType,
      ]),
  );

  const placeholders = queueRows
    .map((_, index) => `($${index * 3 + 1}, $${index * 3 + 2}, $${index * 3 + 3})`)
    .join(", ");

  const queueResult = await client.query(
    `INSERT INTO junction_queues (junction_id, direction, vehicle_type)
     VALUES ${placeholders}
     ON CONFLICT (junction_id, direction, vehicle_type) DO NOTHING`,
    queueRows.flat(),
  );

  return {
    junctionInserted: junctionResult.rowCount ?? 0,
    queuesInserted: queueResult.rowCount ?? 0,
  };
}

/**
 * Ensures the schema exists and the default junction/queues are present.
 *
 * Called both by the CLI entry point below and by `instrumentation.ts` on
 * every server boot, so a fresh PostgreSQL instance (e.g. a new Railway
 * database service) is initialized without a manual migration step.
 */
export async function seedDatabase(): Promise<{
  junctionInserted: number;
  queuesInserted: number;
}> {
  const pool = getPool();
  await applySchema(pool);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const summary = await seedDefaults(client);
    await client.query("COMMIT");
    return summary;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

function isDirectExecution(): boolean {
  // tsx runs this file as CommonJS here; also support ESM-style invocation.
  if (typeof require !== "undefined" && require.main === module) return true;

  const entry = process.argv[1];
  return entry !== undefined && path.basename(entry).startsWith("seed.");
}

async function main(): Promise<void> {
  const { junctionInserted, queuesInserted } = await seedDatabase();

  console.log(
    `Schema applied. Default junction "${DEFAULT_JUNCTION.id}": ` +
      `${junctionInserted} inserted (0 means it already existed).`,
  );
  console.log(
    `Queue rows seeded: ${queuesInserted} inserted ` +
      `(${DIRECTIONS.length} directions x ${VEHICLE_TYPES.length} vehicle types).`,
  );
}

if (isDirectExecution()) {
  main()
    .catch((error: unknown) => {
      console.error(
        "[seed] failed:",
        error instanceof Error ? error.message : error,
      );
      process.exitCode = 1;
    })
    .finally(async () => {
      await closePool();
    });
}

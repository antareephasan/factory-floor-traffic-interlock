import path from "node:path";
import { config as loadDotenv } from "dotenv";
import { Pool, type PoolConfig } from "pg";

/**
 * Load DATABASE_URL from `.env.local` then `.env`, but only when it is not
 * already present in process.env (Docker, CI, Vercel, shell exports).
 * dotenv never overrides an existing variable, so a real environment wins.
 */
function loadEnvironment(): void {
  if (process.env.DATABASE_URL) return;

  loadDotenv({ path: path.resolve(process.cwd(), ".env.local") });
  if (process.env.DATABASE_URL) return;

  loadDotenv({ path: path.resolve(process.cwd(), ".env") });
}

loadEnvironment();

/**
 * Cache the pool on globalThis so Next.js dev hot-reloads do not leak
 * connection pools (each module reload would otherwise open a new one).
 */
const globalForPool = globalThis as typeof globalThis & {
  factoryInterlockPool?: Pool;
};

function createPool(): Pool {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error(
      "DATABASE_URL is not configured. Set it in .env.local or the process environment.",
    );
  }

  const config: PoolConfig = {
    connectionString,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    application_name: "factory-interlock",
  };

  const pool = new Pool(config);

  // Idle clients can be dropped by the server; log instead of crashing.
  pool.on("error", (error) => {
    console.error("[db] unexpected idle client error:", error.message);
  });

  return pool;
}

/** Returns the process-wide singleton pool, creating it on first use. */
export function getPool(): Pool {
  if (!globalForPool.factoryInterlockPool) {
    globalForPool.factoryInterlockPool = createPool();
  }
  return globalForPool.factoryInterlockPool;
}

/**
 * Lazy singleton `pg` Pool. Importing this module does not open connections;
 * the pool is created on first property access (e.g. `pool.query(...)`).
 */
export const pool: Pool = new Proxy({} as Pool, {
  get(_target, property, _receiver) {
    const instance = getPool();
    const value = Reflect.get(instance, property, instance) as unknown;
    return typeof value === "function" ? value.bind(instance) : value;
  },
  has(_target, property) {
    return property in getPool();
  },
});

/** Ends the singleton pool if it exists. Safe to call more than once. */
export async function closePool(): Promise<void> {
  const existing = globalForPool.factoryInterlockPool;
  if (!existing) return;

  // Clear the global first so a failed end() cannot leave a half-closed pool.
  globalForPool.factoryInterlockPool = undefined;
  await existing.end();
}

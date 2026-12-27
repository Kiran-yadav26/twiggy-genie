import { resolve } from "node:path";
import pg from "pg";
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { config } from "./config.js";

export interface Queryable {
  query<T = any>(sql: string, params?: unknown[]): Promise<T[]>;
}
export interface Database extends Queryable {
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS restaurants (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, city TEXT NOT NULL, cuisine TEXT NOT NULL,
  description TEXT NOT NULL, lat DOUBLE PRECISION NOT NULL, lng DOUBLE PRECISION NOT NULL,
  rating REAL NOT NULL, open_hours TEXT NOT NULL, is_open BOOLEAN NOT NULL, price_band INT NOT NULL);
CREATE TABLE IF NOT EXISTS dishes (
  id TEXT PRIMARY KEY, restaurant_id TEXT NOT NULL REFERENCES restaurants(id), name TEXT NOT NULL,
  veg_type TEXT NOT NULL, jain_friendly BOOLEAN NOT NULL, spice_level INT NOT NULL,
  allergens JSONB NOT NULL, price INT NOT NULL, prep_minutes INT NOT NULL, rating REAL NOT NULL);
CREATE INDEX IF NOT EXISTS dishes_restaurant ON dishes(restaurant_id);
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, name TEXT NOT NULL,
  address TEXT NOT NULL, city TEXT NOT NULL, lat DOUBLE PRECISION NOT NULL, lng DOUBLE PRECISION NOT NULL,
  diet TEXT NOT NULL, allergens JSONB NOT NULL, budget INT, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS tokens (
  token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL);
CREATE TABLE IF NOT EXISTS cart_items (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, dish_id TEXT NOT NULL REFERENCES dishes(id),
  quantity INT NOT NULL CHECK (quantity > 0), PRIMARY KEY (user_id, dish_id));
-- Restrictions stated during this order (e.g. "no peanuts"), on top of the profile.
CREATE TABLE IF NOT EXISTS cart_constraints (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  diet TEXT, allergens JSONB NOT NULL DEFAULT '[]');
-- Genie's conversation, kept here only where requests can reach different instances.
CREATE TABLE IF NOT EXISTS chat_sessions (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  data TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS confirmations (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  snapshot TEXT NOT NULL, total INT NOT NULL, max_total INT, expires_at TIMESTAMPTZ NOT NULL, used_at TIMESTAMPTZ);
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id), items JSONB NOT NULL, total INT NOT NULL,
  address TEXT NOT NULL, status TEXT NOT NULL, eta_minutes INT NOT NULL,
  placed_at TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL);
CREATE INDEX IF NOT EXISTS orders_user ON orders(user_id, placed_at DESC);
`;

/** Serialises cart and order writes per user, so concurrent tool calls can't interleave. */
export async function lockUser(q: Queryable, userId: string): Promise<void> {
  await q.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [userId]);
}

async function seed(db: Database): Promise<void> {
  const [{ count }] = await db.query<{ count: string }>("SELECT count(*) FROM dishes");
  if (Number(count) > 0) return;
  const read = (f: string) => readFileSync(new URL(`../data/${f}`, import.meta.url), "utf8");
  await db.tx(async (q) => {
    await q.query(
      "INSERT INTO restaurants SELECT * FROM json_populate_recordset(NULL::restaurants, $1::json) ON CONFLICT DO NOTHING",
      [read("restaurants.json")],
    );
    await q.query(
      "INSERT INTO dishes SELECT * FROM jsonb_populate_recordset(NULL::dishes, $1::jsonb) ON CONFLICT DO NOTHING",
      [read("dishes.json")],
    );
  });
}

export async function createDatabase(): Promise<Database> {
  const db = config.databaseUrl ? postgres(config.databaseUrl) : await embedded(config.pgliteDir);
  await seed(db);
  return db;
}

/** Connects on first use. A failed attempt is retried by the next request, not cached. */
export function lazyDatabase(create: () => Promise<Database>): Database {
  let opening: Promise<Database> | undefined;
  const open = () => (opening ??= create().catch((e) => { opening = undefined; throw e; }));
  return {
    query: async (sql, params) => (await open()).query(sql, params),
    tx: async (fn) => (await open()).tx(fn),
    close: async () => (await opening)?.close(),
  };
}

function postgres(connectionString: string): Database & { init?: Promise<unknown> } {
  const pool = new pg.Pool({ connectionString, max: 10 });
  // Hosted Postgres drops idle connections; without a listener that would crash the process.
  pool.on("error", (e) => console.error("Postgres connection error:", e.message));
  let ready: Promise<unknown> | undefined;
  // CREATE TABLE IF NOT EXISTS is not safe when two instances start on an empty database
  // at once, so they take turns. Sent as one query, this runs as a single transaction,
  // which releases the lock. A failed attempt must be retried, not cached.
  const init = () => (ready ??= pool.query(`SELECT pg_advisory_xact_lock(727274);\n${SCHEMA}`)
    .catch((e) => { ready = undefined; throw e; }));
  return {
    async query(sql, params) {
      await init();
      return (await pool.query(sql, params as any[])).rows;
    },
    async tx(fn) {
      await init();
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await fn({ query: async (s, p) => (await client.query(s, p as any[])).rows });
        await client.query("COMMIT");
        return result;
      } catch (e) {
        await client.query("ROLLBACK");
        throw e;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

async function embedded(dir: string): Promise<Database> {
  const lite = await PGlite.create(dir || undefined);
  await lite.exec(SCHEMA);
  return {
    query: async (sql, params) => (await lite.query(sql, params as any[])).rows as any[],
    tx: (fn) => lite.transaction((t) => fn({ query: async (s, p) => (await t.query(s, p as any[])).rows as any[] })) as Promise<any>,
    close: () => lite.close(),
  };
}

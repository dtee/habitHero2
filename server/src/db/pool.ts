/**
 * PostgreSQL connection pool — the single DB access point for the server.
 * DATABASE_URL selects the environment (dev or prod).
 */
import pg from 'pg';

const { Pool } = pg;

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 10,
  idleTimeoutMillis: 30_000,
});

export async function query<T extends pg.QueryResultRow>(
  text: string,
  params?: unknown[]
): Promise<pg.QueryResult<T>> {
  return pool.query(text, params);
}

export async function one<T extends pg.QueryResultRow>(
  text: string,
  params?: unknown[]
): Promise<T | undefined> {
  const res = await pool.query(text, params);
  return (res.rows[0] as T | undefined) ?? undefined;
}

export async function many<T extends pg.QueryResultRow>(
  text: string,
  params?: unknown[]
): Promise<T[]> {
  const res = await pool.query(text, params);
  return res.rows as T[];
}

export async function closePool(): Promise<void> {
  await pool.end();
}
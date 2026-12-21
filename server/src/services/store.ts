import session from 'express-session';
import connectPgSimpleRaw from 'connect-pg-simple';
import { pool } from '../db/pool.js';

// connect-pg-simple v10 exports a factory: connectPgSimple(session) => Store class
const PgStore = (connectPgSimpleRaw as any)(session);

export const sessionStore = new PgStore({
  pool,
  tableName: 'sessions',
  createTableStatement: `
    CREATE TABLE IF NOT EXISTS sessions (
      sid VARCHAR NOT NULL PRIMARY KEY,
      sess JSONB NOT NULL,
      expire TIMESTAMP NOT NULL
    )`,
  pruneSessionInterval: 60,
});
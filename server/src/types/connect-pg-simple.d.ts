declare module 'connect-pg-simple' {
  import session from 'express-session';
  import { Pool } from 'pg';

  interface PgStoreOptions {
    pool?: Pool;
    tableName?: string;
    createTableStatement?: string;
    pruneSessionInterval?: number;
    schema?: string;
  }

  // v10: module.exports = function connectPgSimple(session) => Store class
  const connectPgSimple: (sessionModule: any) => new (options?: PgStoreOptions) => session.Store;
  export default connectPgSimple;
}
import path from 'node:path';
import pg from 'pg';
import { createPool } from '../../src/common/db.js';
import { runMigrations } from '../../src/common/migrate.js';
import { TEST_DB_NAME, adminUrl, testDbUrl } from './env.js';

export default async function setup(): Promise<void> {
  const admin = new pg.Client({ connectionString: adminUrl() });
  await admin.connect();
  const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [TEST_DB_NAME]);
  if (exists.rowCount === 0) {
    await admin.query(`CREATE DATABASE ${TEST_DB_NAME} OWNER registration`);
  }
  await admin.end();
  const pool = createPool(testDbUrl(), 2);
  await runMigrations(pool, path.resolve('drizzle', 'registration'));
  await pool.end();
}

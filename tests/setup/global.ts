import path from 'node:path';
import pg from 'pg';
import { createPool } from '../../src/common/db.js';
import { runMigrations } from '../../src/common/migrate.js';
import {
  ALLOCATION_TEST_DB_NAME,
  NOTIFICATIONS_TEST_DB_NAME,
  RESULTS_TEST_DB_NAME,
  SCORING_TEST_DB_NAME,
  TEST_DB_NAME,
  adminUrl,
  allocationTestDbUrl,
  notificationsTestDbUrl,
  resultsTestDbUrl,
  scoringTestDbUrl,
  testDbUrl,
} from './env.js';

async function ensureDatabase(admin: pg.Client, name: string, owner: string): Promise<void> {
  const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
  if (exists.rowCount === 0) {
    await admin.query(`CREATE DATABASE ${name} OWNER ${owner}`);
  }
}

export default async function setup(): Promise<void> {
  const admin = new pg.Client({ connectionString: adminUrl() });
  await admin.connect();
  await ensureDatabase(admin, TEST_DB_NAME, 'registration');
  await ensureDatabase(admin, ALLOCATION_TEST_DB_NAME, 'allocation');
  await ensureDatabase(admin, SCORING_TEST_DB_NAME, 'scoring');
  await ensureDatabase(admin, RESULTS_TEST_DB_NAME, 'results');
  await ensureDatabase(admin, NOTIFICATIONS_TEST_DB_NAME, 'notifications');
  await admin.end();

  const targets = [
    { url: testDbUrl(), folder: 'registration' },
    { url: allocationTestDbUrl(), folder: 'allocation' },
    { url: scoringTestDbUrl(), folder: 'scoring' },
    { url: resultsTestDbUrl(), folder: 'results' },
    { url: notificationsTestDbUrl(), folder: 'notifications' },
  ];
  for (const target of targets) {
    const pool = createPool(target.url, 2);
    await runMigrations(pool, path.resolve('drizzle', target.folder));
    await pool.end();
  }
}

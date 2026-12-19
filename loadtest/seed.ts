import path from 'node:path';
import pg from 'pg';
import { createPool } from '../src/common/db.js';
import { runMigrations } from '../src/common/migrate.js';

const total = Number(process.argv[2] ?? 900000);
const adminUrl = process.env.PG_ADMIN_URL ?? 'postgres://postgres:postgres@localhost:5432/postgres';
const loadUrl = process.env.RESULTS_LOAD_DB_URL ?? 'postgres://results:results@localhost:5432/results_load';

if (!Number.isInteger(total) || total < 1 || total > 9999999) {
  throw new Error('give a whole number of candidates between 1 and 9999999');
}

const admin = new pg.Client({ connectionString: adminUrl });
await admin.connect();
await admin.query('DROP DATABASE IF EXISTS results_load WITH (FORCE)');
await admin.query('CREATE DATABASE results_load OWNER results');
await admin.end();

const pool = createPool(loadUrl, 2);
await runMigrations(pool, path.resolve('drizzle', 'results'));

const started = Date.now();
await pool.query(
  `INSERT INTO applicants (applicant_id, date_of_birth)
   SELECT md5('applicant-' || g)::uuid, date '1995-01-01' + (g % 3650)
   FROM generate_series(1, $1::int) g`,
  [total],
);
await pool.query(
  `INSERT INTO norm_versions (version, candidates, formula, key_versions)
   VALUES (1, $1, 'load-test', '{}'::jsonb)`,
  [total],
);
await pool.query(
  `INSERT INTO result_revisions (revision, norm_version, publish_at, reason, created_by, candidates)
   VALUES (1, 1, now() - interval '1 hour', 'load test data', 'loadtest', $1)`,
  [total],
);
await pool.query(
  `INSERT INTO results (revision, roll_no, applicant_id, shift, raw_quarters, wrong, normalised, merit_rank)
   SELECT 1, 'PH26' || lpad(g::text, 7, '0'), md5('applicant-' || g)::uuid,
          1 + g % 3, 400 - (g % 400), g % 30, round(100 - g::numeric / 100000, 2), g
   FROM generate_series(1, $1::int) g`,
  [total],
);
await pool.query('ANALYZE');
const size = await pool.query(`SELECT pg_size_pretty(pg_database_size('results_load')) AS size`);
await pool.end();
console.log(`seeded ${total} results in ${((Date.now() - started) / 1000).toFixed(1)} s, database size ${size.rows[0].size}`);
console.log('rank of roll number PH26 + 7 digits n is n, and the date of birth is 1995-01-01 plus (n mod 3650) days');

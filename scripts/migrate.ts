import fs from 'node:fs';
import path from 'node:path';
import { createPool } from '../src/common/db.js';
import { runMigrations } from '../src/common/migrate.js';
import { SERVICES, dbUrl, type ServiceName } from '../src/common/services.js';

const requested = process.argv.slice(2);
const targets = (requested.length > 0 ? requested : [...SERVICES]) as ServiceName[];

for (const service of targets) {
  const folder = path.resolve('drizzle', service);
  if (!fs.existsSync(folder)) {
    console.log(`skip ${service}: no migrations yet`);
    continue;
  }
  const pool = createPool(dbUrl(service), 2);
  await runMigrations(pool, folder);
  await pool.end();
  console.log(`migrated ${service}`);
}

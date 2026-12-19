import { OffsetClock } from '../../common/clock.js';
import { createPool } from '../../common/db.js';
import { createLogger } from '../../common/logger.js';
import { createObjectStore } from '../../common/objectStore.js';
import { createRedis } from '../../common/redis.js';
import { dbUrl, redisUrl } from '../../common/services.js';
import { loadConfig, loadMarkConfig, loadScanConfig } from './config.js';
import { createScoring } from './index.js';
import { createScanQueue } from './scan.js';

const logger = createLogger('scoring-api');
const config = loadConfig();
const scanConfig = loadScanConfig();
const markConfig = loadMarkConfig();
const pool = createPool(dbUrl('scoring'));
const redis = createRedis(redisUrl());
const clock = new OffsetClock(redis);
await clock.start();
const store = createObjectStore();
await store.ensureReady();
const queue = createScanQueue(scanConfig);

const { app } = createScoring({ pool, clock, logger, config, store, scanConfig, markConfig, queue });
app.listen(config.port, () => {
  logger.info({ port: config.port }, 'scoring api listening');
});

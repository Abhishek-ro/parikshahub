import { OffsetClock } from '../../common/clock.js';
import { createPool } from '../../common/db.js';
import { createLogger } from '../../common/logger.js';
import { createObjectStore } from '../../common/objectStore.js';
import { createRedis } from '../../common/redis.js';
import { dbUrl, redisUrl } from '../../common/services.js';
import { sleep } from '../../common/util.js';
import { loadScanConfig } from './config.js';
import { createScanQueue, ScanService } from './scan.js';

const logger = createLogger('scan-worker');
const config = loadScanConfig();
const pool = createPool(dbUrl('scoring'), 20);
const redis = createRedis(redisUrl());
const clock = new OffsetClock(redis);
await clock.start();
const store = createObjectStore();
await store.ensureReady();
const queue = createScanQueue(config);
const scan = new ScanService({ pool, clock, logger, store, config, queue });

scan.startWorkers();
logger.info('scan read workers started');

for (;;) {
  try {
    const requeued = await scan.requeueReceived();
    if (requeued > 0) {
      logger.info({ requeued }, 'requeued sheets that were still waiting');
    }
  } catch (err) {
    logger.error({ err }, 'requeue sweep failed');
  }
  await sleep(10000);
}

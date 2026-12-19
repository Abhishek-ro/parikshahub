import { OffsetClock } from '../../common/clock.js';
import { createPool } from '../../common/db.js';
import { createLogger } from '../../common/logger.js';
import { createObjectStore } from '../../common/objectStore.js';
import { createRedis } from '../../common/redis.js';
import { dbUrl, redisUrl } from '../../common/services.js';
import { sleep } from '../../common/util.js';
import { CardService, createCardQueues, loadCardConfig } from './cards.js';

const logger = createLogger('card-worker');
const config = loadCardConfig();
const pool = createPool(dbUrl('allocation'), 20);
const redis = createRedis(redisUrl());
const clock = new OffsetClock(redis);
await clock.start();
const store = createObjectStore();
await store.ensureReady();
const queues = createCardQueues(config);
const cards = new CardService({ pool, clock, logger, store, config, queues });

const which = (process.env.ADMIT_WORKER ?? 'both') as 'bulk' | 'urgent' | 'both';
cards.startWorkers(which);
logger.info({ which }, 'card workers started');

for (;;) {
  try {
    const requeued = await cards.requeuePending();
    if (requeued.chunks > 0 || requeued.cards > 0) {
      logger.info(requeued, 'requeued pending card work');
    }
  } catch (err) {
    logger.error({ err }, 'requeue sweep failed');
  }
  await sleep(10000);
}

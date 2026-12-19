import { OffsetClock } from '../../common/clock.js';
import { createPool } from '../../common/db.js';
import { createLogger } from '../../common/logger.js';
import { createObjectStore } from '../../common/objectStore.js';
import { createRedis } from '../../common/redis.js';
import { dbUrl, redisUrl } from '../../common/services.js';
import { createCardQueues, loadCardConfig } from './cards.js';
import { loadConfig } from './config.js';
import { createAllocation } from './index.js';

const logger = createLogger('allocation-api');
const config = loadConfig();
const cardConfig = loadCardConfig();
const pool = createPool(dbUrl('allocation'));
const redis = createRedis(redisUrl());
const clock = new OffsetClock(redis);
await clock.start();
const store = createObjectStore();
await store.ensureReady();
const queues = createCardQueues(cardConfig);

const { app } = createAllocation({ pool, clock, logger, config, store, cardConfig, queues });
app.listen(config.port, () => {
  logger.info({ port: config.port }, 'allocation api listening');
});

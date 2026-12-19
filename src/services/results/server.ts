import { OffsetClock } from '../../common/clock.js';
import { createPool } from '../../common/db.js';
import { createLogger } from '../../common/logger.js';
import { createRedis } from '../../common/redis.js';
import { dbUrl, redisUrl } from '../../common/services.js';
import { loadConfig } from './config.js';
import { createResults } from './index.js';

const logger = createLogger('results-api');
const config = loadConfig();
const pool = createPool(dbUrl('results'), 20);
const redis = createRedis(redisUrl());
const clock = new OffsetClock(redis);
await clock.start();

const { app } = createResults({ pool, clock, logger, config, redis });
app.listen(config.port, () => {
  logger.info({ port: config.port }, 'results api listening');
});

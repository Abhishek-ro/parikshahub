import { OffsetClock } from '../../common/clock.js';
import { createPool } from '../../common/db.js';
import { createLogger } from '../../common/logger.js';
import { createRedis } from '../../common/redis.js';
import { dbUrl, redisUrl } from '../../common/services.js';
import { loadConfig } from './config.js';
import { createNotifications } from './index.js';

const logger = createLogger('notifications-api');
const config = loadConfig();
const pool = createPool(dbUrl('notifications'), 10);
const redis = createRedis(redisUrl());
const clock = new OffsetClock(redis);
await clock.start();

const { app } = createNotifications({ pool, clock, logger, config });
app.listen(config.port, () => {
  logger.info({ port: config.port }, 'notifications api listening');
});

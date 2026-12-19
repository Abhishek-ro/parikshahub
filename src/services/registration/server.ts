import { OffsetClock } from '../../common/clock.js';
import { createPool } from '../../common/db.js';
import { createLogger } from '../../common/logger.js';
import { createRedis } from '../../common/redis.js';
import { dbUrl, redisUrl } from '../../common/services.js';
import { loadConfig } from './config.js';
import { httpGatewayClient } from './gateway.js';
import { createRegistration } from './index.js';

const logger = createLogger('registration-api');
const config = loadConfig();
const pool = createPool(dbUrl('registration'));
const redis = createRedis(redisUrl());
const clock = new OffsetClock(redis);
await clock.start();

const gateway = httpGatewayClient(config.gatewayUrl, config.gatewayTimeoutMs);
const { app } = createRegistration({ pool, clock, gateway, config, logger });

app.listen(config.port, () => {
  logger.info({ port: config.port }, 'registration api listening');
});

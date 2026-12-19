import { OffsetClock } from '../../common/clock.js';
import { createPool } from '../../common/db.js';
import { createLogger } from '../../common/logger.js';
import { startRelay } from '../../common/outbox.js';
import { createRedis } from '../../common/redis.js';
import { dbUrl, redisUrl, streamName } from '../../common/services.js';
import { sleep } from '../../common/util.js';
import { loadConfig } from './config.js';
import { httpGatewayClient } from './gateway.js';
import { PaymentService } from './payments.js';

const logger = createLogger('registration-worker');
const config = loadConfig();
const pool = createPool(dbUrl('registration'));
const redis = createRedis(redisUrl());
const clock = new OffsetClock(redis);
await clock.start();

const gateway = httpGatewayClient(config.gatewayUrl, config.gatewayTimeoutMs);
const payments = new PaymentService({ pool, clock, gateway, config, logger });

startRelay({
  pool,
  redis,
  producer: 'registration',
  stream: streamName('registration'),
  logger,
});
logger.info('outbox relay started');

while (true) {
  try {
    await payments.sweepOnce();
  } catch (err) {
    logger.error({ err }, 'payment sweep failed');
  }
  await sleep(config.sweepEveryMs);
}

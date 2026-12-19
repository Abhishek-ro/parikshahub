import { OffsetClock } from '../../common/clock.js';
import { createPool } from '../../common/db.js';
import { instanceId } from '../../common/instance.js';
import { createLogger } from '../../common/logger.js';
import { startRelay } from '../../common/outbox.js';
import { createRedis } from '../../common/redis.js';
import { dbUrl, redisUrl, streamName } from '../../common/services.js';
import { startConsumer } from '../../common/streams.js';
import { currentVersions } from '../../common/versions.js';
import { sleep } from '../../common/util.js';
import { loadConfig } from './config.js';
import { httpGatewayClient } from './gateway.js';
import { PaymentService } from './payments.js';
import { RefundService } from './refunds.js';

const logger = createLogger('registration-worker');
const config = loadConfig();
const pool = createPool(dbUrl('registration'));
const redis = createRedis(redisUrl());
const clock = new OffsetClock(redis);
await clock.start();

const gateway = httpGatewayClient(config.gatewayUrl, config.gatewayTimeoutMs);
const deps = { pool, clock, gateway, config, logger };
const payments = new PaymentService(deps);
const refunds = new RefundService(deps);

startRelay({
  pool,
  redis,
  producer: 'registration',
  stream: streamName('registration'),
  logger,
});
logger.info('outbox relay started');

startConsumer({
  redis,
  stream: streamName('scoring'),
  group: 'registration',
  consumer: `registration-${instanceId}`,
  logger,
  versions: currentVersions(['ObjectionRaised', 'ObjectionUpheld', 'ObjectionRejected']),
  handler: async (event) => {
    await refunds.handleScoringEvent(event);
  },
});

while (true) {
  try {
    await payments.sweepOnce();
  } catch (err) {
    logger.error({ err }, 'payment sweep failed');
  }
  try {
    await refunds.sweepOnce();
  } catch (err) {
    logger.error({ err }, 'refund sweep failed');
  }
  await sleep(config.sweepEveryMs);
}

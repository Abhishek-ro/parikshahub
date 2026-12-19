import { OffsetClock } from '../../common/clock.js';
import { createPool } from '../../common/db.js';
import { instanceId } from '../../common/instance.js';
import { createLogger } from '../../common/logger.js';
import { startRelay } from '../../common/outbox.js';
import { createRedis } from '../../common/redis.js';
import { dbUrl, redisUrl, streamName } from '../../common/services.js';
import { startConsumer } from '../../common/streams.js';
import { currentVersions } from '../../common/versions.js';
import { AllocationService } from './service.js';

const logger = createLogger('allocation-worker');
const pool = createPool(dbUrl('allocation'));
const redis = createRedis(redisUrl());
const clock = new OffsetClock(redis);
await clock.start();
const service = new AllocationService({ pool, clock, logger });

startRelay({
  pool,
  redis,
  producer: 'allocation',
  stream: streamName('allocation'),
  logger,
});

startConsumer({
  redis,
  stream: streamName('registration'),
  group: 'allocation',
  consumer: `allocation-${instanceId}`,
  logger,
  versions: currentVersions(['ApplicationCompleted']),
  handler: async (event) => {
    await service.handleRegistrationEvent(event);
  },
});

logger.info('allocation worker started');

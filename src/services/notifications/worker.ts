import { OffsetClock } from '../../common/clock.js';
import { createPool } from '../../common/db.js';
import { instanceId } from '../../common/instance.js';
import { createLogger } from '../../common/logger.js';
import { startRelay } from '../../common/outbox.js';
import { createRedis } from '../../common/redis.js';
import { dbUrl, redisUrl, streamName } from '../../common/services.js';
import { startConsumer } from '../../common/streams.js';
import { currentVersions } from '../../common/versions.js';
import { loadConfig } from './config.js';
import { createNotifications } from './index.js';

const logger = createLogger('notifications-worker');
const config = loadConfig();
const pool = createPool(dbUrl('notifications'), 10);
const redis = createRedis(redisUrl());
const clock = new OffsetClock(redis);
await clock.start();
const { service } = createNotifications({ pool, clock, logger, config });

startRelay({ pool, redis, producer: 'notifications', stream: streamName('notifications'), logger });

startConsumer({
  redis,
  stream: streamName('registration'),
  group: 'notifications',
  consumer: `notifications-${instanceId}`,
  logger,
  versions: currentVersions(['ApplicationCompleted', 'RefundIssued']),
  handler: async (event) => {
    await service.handleRegistrationEvent(event);
  },
});

startConsumer({
  redis,
  stream: streamName('allocation'),
  group: 'notifications',
  consumer: `notifications-${instanceId}`,
  logger,
  versions: currentVersions(['AdmitCardIssued']),
  handler: async (event) => {
    await service.handleAllocationEvent(event);
  },
});

startConsumer({
  redis,
  stream: streamName('results'),
  group: 'notifications',
  consumer: `notifications-${instanceId}`,
  logger,
  versions: currentVersions(['ResultsPublished']),
  handler: async (event) => {
    await service.handleResultsEvent(event);
  },
});

service.startSender(config.senderPollMs);
service.startDeliverer(config.deptPollMs);
logger.info('notifications worker started');

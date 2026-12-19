import { OffsetClock } from '../../common/clock.js';
import { createPool } from '../../common/db.js';
import { instanceId } from '../../common/instance.js';
import { createLogger } from '../../common/logger.js';
import { startRelay } from '../../common/outbox.js';
import { createRedis } from '../../common/redis.js';
import { dbUrl, redisUrl, streamName } from '../../common/services.js';
import { startConsumer } from '../../common/streams.js';
import { currentVersions } from '../../common/versions.js';
import { createObjectStore } from '../../common/objectStore.js';
import { loadScanConfig } from './config.js';
import { ObjectionService } from './objections.js';
import { createScanQueue, ScanService } from './scan.js';

const logger = createLogger('scoring-worker');
const pool = createPool(dbUrl('scoring'));
const redis = createRedis(redisUrl());
const clock = new OffsetClock(redis);
await clock.start();
const store = createObjectStore();
const scanConfig = loadScanConfig();
const queue = createScanQueue(scanConfig);
const scan = new ScanService({ pool, clock, logger, store, config: scanConfig, queue });
const objections = new ObjectionService({ pool, clock, logger });

startRelay({
  pool,
  redis,
  producer: 'scoring',
  stream: streamName('scoring'),
  logger,
});

startConsumer({
  redis,
  stream: streamName('allocation'),
  group: 'scoring',
  consumer: `scoring-${instanceId}`,
  logger,
  versions: currentVersions(['AdmitCardIssued', 'AttendanceRecorded']),
  handler: async (event) => {
    await scan.handleAllocationEvent(event);
  },
});

startConsumer({
  redis,
  stream: streamName('registration'),
  group: 'scoring',
  consumer: `scoring-${instanceId}`,
  logger,
  versions: currentVersions(['ObjectionFeePaid']),
  handler: async (event) => {
    await objections.handleRegistrationEvent(event);
  },
});

logger.info('scoring worker started');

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
import { ResultsService } from './service.js';

const logger = createLogger('results-worker');
const config = loadConfig();
const pool = createPool(dbUrl('results'), 10);
const redis = createRedis(redisUrl());
const clock = new OffsetClock(redis);
await clock.start();
const service = new ResultsService({ pool, clock, logger });

startRelay({ pool, redis, producer: 'results', stream: streamName('results'), logger });

startConsumer({
  redis,
  stream: streamName('scoring'),
  group: 'results',
  consumer: `results-${instanceId}`,
  logger,
  versions: currentVersions([
    'CandidateScored',
    'NormalisationCompleted',
    'KeyVersionPublished',
    'KeyRevisionApplied',
    'RevisionRunFailed',
  ]),
  handler: async (event) => {
    await service.handleScoringEvent(event);
  },
});

startConsumer({
  redis,
  stream: streamName('registration'),
  group: 'results',
  consumer: `results-${instanceId}`,
  logger,
  versions: currentVersions(['ApplicationCompleted']),
  handler: async (event) => {
    await service.handleRegistrationEvent(event);
  },
});

service.startAnnouncer(config.announcePollMs);
logger.info('results worker started');

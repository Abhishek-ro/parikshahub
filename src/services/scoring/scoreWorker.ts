import { OffsetClock } from '../../common/clock.js';
import { createPool } from '../../common/db.js';
import { createLogger } from '../../common/logger.js';
import { createRedis } from '../../common/redis.js';
import { dbUrl, redisUrl } from '../../common/services.js';
import { loadMarkConfig } from './config.js';
import { MarkService } from './marking.js';

const logger = createLogger('score-worker');
const config = loadMarkConfig();
const pool = createPool(dbUrl('scoring'), config.lanes + 6);
const redis = createRedis(redisUrl());
const clock = new OffsetClock(redis);
await clock.start();
const marks = new MarkService({ pool, clock, logger, config });

marks.startLoops();
logger.info({ lanes: config.lanes, batchSize: config.batchSize }, 'scoring workers started');

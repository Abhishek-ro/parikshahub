import type { Clock } from '../../common/clock.js';
import type { Redis } from 'ioredis';
import type { Pool } from '../../common/db.js';
import type { Logger } from '../../common/logger.js';
import { buildApi } from './api.js';
import type { ResultsConfig } from './config.js';
import { redisLookupGuard } from './lookupGuard.js';
import { ResultsService } from './service.js';

export function createResults(deps: { pool: Pool; clock: Clock; logger: Logger; config: ResultsConfig; redis?: Redis }) {
  const service = new ResultsService({ pool: deps.pool, clock: deps.clock, logger: deps.logger });
  const guard = deps.redis
    ? redisLookupGuard(deps.redis, deps.config.lookupMaxMisses, deps.config.lookupMissWindowSeconds, deps.logger)
    : undefined;
  const app = buildApi({ config: deps.config, logger: deps.logger, guard }, service);
  return { app, service };
}

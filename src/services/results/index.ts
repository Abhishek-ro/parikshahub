import type { Clock } from '../../common/clock.js';
import type { Pool } from '../../common/db.js';
import type { Logger } from '../../common/logger.js';
import { buildApi } from './api.js';
import type { ResultsConfig } from './config.js';
import { ResultsService } from './service.js';

export function createResults(deps: { pool: Pool; clock: Clock; logger: Logger; config: ResultsConfig }) {
  const service = new ResultsService({ pool: deps.pool, clock: deps.clock, logger: deps.logger });
  const app = buildApi({ config: deps.config, logger: deps.logger }, service);
  return { app, service };
}

import type { Clock } from '../../common/clock.js';
import type { Pool } from '../../common/db.js';
import type { Logger } from '../../common/logger.js';
import type { ObjectStore } from '../../common/objectStore.js';
import { buildApi } from './api.js';
import type { MarkConfig, ScanConfig, ScoringConfig } from './config.js';
import { MarkService } from './marking.js';
import { ObjectionService } from './objections.js';
import { ScanService, type ScanQueue } from './scan.js';

export function createScoring(deps: {
  pool: Pool;
  clock: Clock;
  logger: Logger;
  config: ScoringConfig;
  store: ObjectStore;
  scanConfig: ScanConfig;
  markConfig: MarkConfig;
  queue: ScanQueue;
}) {
  const scan = new ScanService({
    pool: deps.pool,
    clock: deps.clock,
    logger: deps.logger,
    store: deps.store,
    config: deps.scanConfig,
    queue: deps.queue,
  });
  const marks = new MarkService({
    pool: deps.pool,
    clock: deps.clock,
    logger: deps.logger,
    config: deps.markConfig,
  });
  const objections = new ObjectionService({ pool: deps.pool, clock: deps.clock, logger: deps.logger });
  const app = buildApi({ config: deps.config, logger: deps.logger }, scan, marks, objections);
  return { app, scan, marks, objections };
}

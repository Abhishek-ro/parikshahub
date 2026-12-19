import type { Clock } from '../../common/clock.js';
import type { Pool } from '../../common/db.js';
import type { Logger } from '../../common/logger.js';
import type { ObjectStore } from '../../common/objectStore.js';
import { buildApi } from './api.js';
import { AttendanceService } from './attendance.js';
import { CardService, type CardConfig, type CardQueues } from './cards.js';
import type { AllocationConfig } from './config.js';
import { AllocationService } from './service.js';

export function createAllocation(deps: {
  pool: Pool;
  clock: Clock;
  logger: Logger;
  config: AllocationConfig;
  store: ObjectStore;
  cardConfig: CardConfig;
  queues: CardQueues;
}) {
  const service = new AllocationService({ pool: deps.pool, clock: deps.clock, logger: deps.logger });
  const cards = new CardService({
    pool: deps.pool,
    clock: deps.clock,
    logger: deps.logger,
    store: deps.store,
    config: deps.cardConfig,
    queues: deps.queues,
  });
  const attendance = new AttendanceService({
    pool: deps.pool,
    clock: deps.clock,
    logger: deps.logger,
    lateAfterMs: deps.config.attendanceLateAfterMs,
  });
  const app = buildApi({ config: deps.config, logger: deps.logger }, service, cards, attendance);
  return { app, service, cards, attendance };
}

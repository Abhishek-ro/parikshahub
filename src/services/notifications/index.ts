import type { Clock } from '../../common/clock.js';
import type { Pool } from '../../common/db.js';
import type { Logger } from '../../common/logger.js';
import { buildApi } from './api.js';
import type { NotificationsConfig } from './config.js';
import { NotificationsService } from './service.js';
import { httpVendor, type VendorClient } from './vendor.js';

export function createNotifications(deps: {
  pool: Pool;
  clock: Clock;
  logger: Logger;
  config: NotificationsConfig;
  vendor?: VendorClient;
}) {
  const vendor = deps.vendor ?? httpVendor(deps.config.vendorUrl, deps.config.sendTimeoutMs);
  const service = new NotificationsService({
    pool: deps.pool,
    clock: deps.clock,
    logger: deps.logger,
    config: deps.config,
    vendor,
  });
  const app = buildApi({ config: deps.config, logger: deps.logger }, service);
  return { app, service };
}

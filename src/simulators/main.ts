import { env, envInt } from '../common/config.js';
import { createLogger } from '../common/logger.js';
import { createGatewaySim } from './gateway.js';
import { createVendorSim } from './vendor.js';

const logger = createLogger('simulators');
const gateway = createGatewaySim(env('GATEWAY_SECRET', 'dev-gateway-secret'));
const port = envInt('GATEWAY_PORT', 4001);

gateway.app.listen(port, () => {
  logger.info({ port }, 'gateway simulator listening');
});

const vendor = createVendorSim({
  secret: env('VENDOR_SECRET', 'dev-vendor-secret'),
  departmentSecret: env('DEPARTMENT_SECRET', 'dev-department-secret'),
  callbackBase: env('NOTIFICATIONS_CALLBACK_URL', 'http://localhost:3005/callbacks'),
});
const vendorPort = envInt('VENDOR_PORT', 4002);

vendor.app.listen(vendorPort, () => {
  logger.info({ port: vendorPort }, 'messaging vendor and department simulator listening');
});

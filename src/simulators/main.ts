import { env, envInt } from '../common/config.js';
import { createLogger } from '../common/logger.js';
import { createGatewaySim } from './gateway.js';

const logger = createLogger('simulators');
const gateway = createGatewaySim(env('GATEWAY_SECRET', 'dev-gateway-secret'));
const port = envInt('GATEWAY_PORT', 4001);

gateway.app.listen(port, () => {
  logger.info({ port }, 'gateway simulator listening');
});

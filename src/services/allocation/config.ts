import { envInt } from '../../common/config.js';
import { jwtSecret } from '../../common/services.js';

export interface AllocationConfig {
  port: number;
  jwtSecret: string;
}

export function loadConfig(): AllocationConfig {
  return {
    port: envInt('ALLOCATION_PORT', 3002),
    jwtSecret: jwtSecret(),
  };
}

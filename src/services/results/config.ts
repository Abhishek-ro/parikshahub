import { envInt } from '../../common/config.js';
import { jwtSecret } from '../../common/services.js';

export interface ResultsConfig {
  port: number;
  jwtSecret: string;
  announcePollMs: number;
}

export function loadConfig(): ResultsConfig {
  return {
    port: envInt('RESULTS_PORT', 3004),
    jwtSecret: jwtSecret(),
    announcePollMs: envInt('RESULTS_ANNOUNCE_POLL_MS', 500),
  };
}

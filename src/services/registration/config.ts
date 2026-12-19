import { env, envInt } from '../../common/config.js';
import { jwtSecret } from '../../common/services.js';

export interface RegistrationConfig {
  port: number;
  gatewayUrl: string;
  gatewaySecret: string;
  gatewayTimeoutMs: number;
  publicBaseUrl: string;
  feePaise: number;
  objectionFeePaise: number;
  notFoundGraceMs: number;
  sweepMinAgeMs: number;
  sweepEveryMs: number;
  jwtSecret: string;
}

export function loadConfig(): RegistrationConfig {
  return {
    port: envInt('REGISTRATION_PORT', 3001),
    gatewayUrl: env('GATEWAY_URL', 'http://localhost:4001'),
    gatewaySecret: env('GATEWAY_SECRET', 'dev-gateway-secret'),
    gatewayTimeoutMs: envInt('GATEWAY_TIMEOUT_MS', 3000),
    publicBaseUrl: env('REGISTRATION_PUBLIC_URL', 'http://localhost:3001'),
    feePaise: envInt('EXAM_FEE_PAISE', 50000),
    objectionFeePaise: envInt('OBJECTION_FEE_PAISE', 10000),
    notFoundGraceMs: envInt('NOT_FOUND_GRACE_MS', 10 * 60 * 1000),
    sweepMinAgeMs: envInt('SWEEP_MIN_AGE_MS', 10 * 1000),
    sweepEveryMs: envInt('SWEEP_EVERY_MS', 5 * 1000),
    jwtSecret: jwtSecret(),
  };
}

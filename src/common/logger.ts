import pino from 'pino';
import { currentTraceId } from './trace.js';

export function createLogger(service: string) {
  return pino({
    name: service,
    level: process.env.LOG_LEVEL ?? 'info',
    mixin: () => ({ traceId: currentTraceId() }),
  });
}

export type Logger = ReturnType<typeof createLogger>;

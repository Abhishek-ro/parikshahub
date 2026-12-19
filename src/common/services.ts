import { env } from './config.js';

export const SERVICES = ['registration', 'allocation', 'scoring', 'results', 'notifications'] as const;
export type ServiceName = (typeof SERVICES)[number];

export function dbUrl(service: ServiceName): string {
  return env(
    `${service.toUpperCase()}_DB_URL`,
    `postgres://${service}:${service}@localhost:5432/${service}`,
  );
}

export function redisUrl(): string {
  return env('REDIS_URL', 'redis://localhost:6379');
}

export function streamName(service: ServiceName): string {
  return `ev.${service}`;
}

export function jwtSecret(): string {
  return env('JWT_SECRET', 'dev-only-not-a-real-secret');
}

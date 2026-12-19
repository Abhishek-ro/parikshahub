import type { ConnectionOptions } from 'bullmq';
import { redisUrl } from './services.js';

export function bullConnection(url = redisUrl()): ConnectionOptions {
  const parsed = new URL(url);
  return {
    host: parsed.hostname,
    port: Number(parsed.port || 6379),
    username: parsed.username || undefined,
    password: parsed.password || undefined,
  };
}

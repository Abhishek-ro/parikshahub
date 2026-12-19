import type { Redis } from 'ioredis';
import type { Logger } from '../../common/logger.js';

export interface LookupGuard {
  blockedFor(rollNo: string): Promise<number>;
  recordMiss(rollNo: string): Promise<void>;
}

function keyOf(rollNo: string): string {
  return `lookup-miss:${rollNo}`;
}

export function redisLookupGuard(redis: Redis, maxMisses: number, windowSeconds: number, logger: Logger): LookupGuard {
  return {
    async blockedFor(rollNo) {
      try {
        const seen = Number((await redis.get(keyOf(rollNo))) ?? 0);
        if (seen < maxMisses) {
          return 0;
        }
        return Math.max(await redis.ttl(keyOf(rollNo)), 1);
      } catch (err) {
        logger.warn({ err }, 'lookup guard unavailable, letting the lookup through');
        return 0;
      }
    },
    async recordMiss(rollNo) {
      try {
        await redis.multi().set(keyOf(rollNo), '0', 'EX', windowSeconds, 'NX').incr(keyOf(rollNo)).exec();
      } catch (err) {
        logger.warn({ err }, 'lookup guard could not record a miss');
      }
    },
  };
}

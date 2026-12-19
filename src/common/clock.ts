import type { Redis } from 'ioredis';

export interface Clock {
  now(): Date;
}

export const CLOCK_KEY = 'clock:offset_ms';

export class SystemClock implements Clock {
  now(): Date {
    return new Date();
  }
}

export class OffsetClock implements Clock {
  private offsetMs = 0;
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly redis: Redis) {}

  async start(refreshMs = 500): Promise<void> {
    await this.refresh();
    this.timer = setInterval(() => {
      void this.refresh().catch(() => undefined);
    }, refreshMs);
    this.timer.unref();
  }

  async refresh(): Promise<void> {
    const raw = await this.redis.get(CLOCK_KEY);
    this.offsetMs = raw ? Number(raw) : 0;
  }

  now(): Date {
    return new Date(Date.now() + this.offsetMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
    }
  }
}

export async function setClockOffset(redis: Redis, offsetMs: number): Promise<void> {
  await redis.set(CLOCK_KEY, String(offsetMs));
}

export async function setClockTo(redis: Redis, target: Date): Promise<void> {
  await setClockOffset(redis, target.getTime() - Date.now());
}

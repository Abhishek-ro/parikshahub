import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createRedis, type Redis } from '../../src/common/redis.js';
import { redisUrl } from '../../src/common/services.js';
import { redisLookupGuard } from '../../src/services/results/lookupGuard.js';
import { createLogger } from '../../src/common/logger.js';
import { rollOf, startResultsHarness, type Cand, type ResultsHarness } from '../helpers/resultsHarness.js';

const SIX: Cand[] = [
  { n: 1, shift: 1, quarters: 50, wrong: 2, normalised: '12.50', dob: '2000-01-01' },
  { n: 2, shift: 1, quarters: 50, wrong: 2, normalised: '12.50', dob: '2000-06-01' },
  { n: 3, shift: 2, quarters: 52, wrong: 3, normalised: '12.50', dob: '1999-01-01' },
];

let redis: Redis;
let h: ResultsHarness;
let live = false;

function inSeconds(seconds: number): string {
  return new Date(h.clock.now().getTime() + seconds * 1000).toISOString();
}

function lookup(n: number, dob: string) {
  return h.api('GET', `/results/lookup?rollNo=${rollOf(n)}&dob=${dob}`);
}

async function publish() {
  await h.loadNormalisation(SIX, 1);
  const at = inSeconds(30);
  const staged = await h.api('POST', '/admin/results/revisions', { token: h.adminToken(), body: { publishAt: at, reason: 'first publication' } });
  expect(staged.status).toBe(201);
  h.clock.set(new Date(at));
}

async function clearKeys() {
  const keys = await redis.keys('lookup-miss:*');
  if (keys.length > 0) {
    await redis.del(...keys);
  }
}

beforeAll(() => {
  redis = createRedis(redisUrl());
});

afterAll(() => {
  redis.disconnect();
});

beforeEach(async () => {
  await clearKeys();
});

afterEach(async () => {
  if (live) {
    await h.close();
    live = false;
  }
  await clearKeys();
});

describe('wrong guesses on the result lookup', () => {
  it('locks one roll number after too many wrong dates and leaves the others alone', async () => {
    live = true;
    h = await startResultsHarness({ redis, config: { lookupMaxMisses: 3, lookupMissWindowSeconds: 60 } });
    await h.resetState();
    await publish();

    for (const dob of ['1990-01-01', '1990-01-02', '1990-01-03']) {
      const miss = await lookup(1, dob);
      expect(miss.status).toBe(404);
      expect(miss.json.code).toBe('not_found');
    }
    const locked = await lookup(1, '1990-01-04');
    expect(locked.status).toBe(429);
    expect(locked.json.code).toBe('too_many_tries');
    expect(Number(locked.retryAfter)).toBeGreaterThan(0);
    expect(Number(locked.retryAfter)).toBeLessThanOrEqual(60);

    const rightButLocked = await lookup(1, '2000-01-01');
    expect(rightButLocked.status).toBe(429);

    const other = await lookup(2, '2000-06-01');
    expect(other.status).toBe(200);
    expect(other.json.rollNo).toBe(rollOf(2));
  });

  it('does not count a correct lookup or a lookup before the results are out', async () => {
    live = true;
    h = await startResultsHarness({ redis, config: { lookupMaxMisses: 2, lookupMissWindowSeconds: 60 } });
    await h.resetState();
    await h.loadNormalisation(SIX, 1);
    const at = inSeconds(30);
    await h.api('POST', '/admin/results/revisions', { token: h.adminToken(), body: { publishAt: at, reason: 'first publication' } });

    for (let i = 0; i < 6; i += 1) {
      const early = await lookup(1, '2000-01-01');
      expect(early.status).toBe(404);
      expect(early.json.code).toBe('not_published');
    }
    h.clock.set(new Date(at));
    for (let i = 0; i < 4; i += 1) {
      expect((await lookup(1, '2000-01-01')).status).toBe(200);
    }
    expect((await lookup(1, '1990-01-01')).status).toBe(404);
    expect((await lookup(1, '2000-01-01')).status).toBe(200);
  });

  it('forgets the wrong guesses after the window', async () => {
    live = true;
    h = await startResultsHarness({ redis, config: { lookupMaxMisses: 2, lookupMissWindowSeconds: 1 } });
    await h.resetState();
    await publish();

    await lookup(1, '1990-01-01');
    await lookup(1, '1990-01-02');
    expect((await lookup(1, '2000-01-01')).status).toBe(429);
    await new Promise((resolve) => setTimeout(resolve, 1300));
    expect((await lookup(1, '2000-01-01')).status).toBe(200);
  });

  it('lets the lookup through when redis is not answering', async () => {
    const broken = {
      get: async () => {
        throw new Error('redis down');
      },
      ttl: async () => {
        throw new Error('redis down');
      },
      multi: () => {
        throw new Error('redis down');
      },
    } as unknown as Redis;
    live = true;
    h = await startResultsHarness({ redis: broken, config: { lookupMaxMisses: 1, lookupMissWindowSeconds: 60 } });
    await h.resetState();
    await publish();

    for (let i = 0; i < 3; i += 1) {
      expect((await lookup(1, '1990-01-01')).status).toBe(404);
    }
    expect((await lookup(1, '2000-01-01')).status).toBe(200);
  });

  it('counts misses atomically when many wrong guesses arrive together', async () => {
    const guard = redisLookupGuard(redis, 5, 60, createLogger('ratelimit-test'));
    await Promise.all(Array.from({ length: 40 }, () => guard.recordMiss('PH260000099')));
    expect(await redis.get('lookup-miss:PH260000099')).toBe('40');
    expect(await redis.ttl('lookup-miss:PH260000099')).toBeGreaterThan(0);
    expect(await guard.blockedFor('PH260000099')).toBeGreaterThan(0);
    expect(await guard.blockedFor('PH260000098')).toBe(0);
  });
});

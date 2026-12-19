import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createPool, tx, type Pool } from '../../src/common/db.js';
import { createLogger } from '../../src/common/logger.js';
import { addEvent, relayOnce } from '../../src/common/outbox.js';
import { createRedis, type Redis } from '../../src/common/redis.js';
import { redisUrl } from '../../src/common/services.js';
import { testDbUrl } from '../setup/env.js';

let pool: Pool;
let redis: Redis;

beforeAll(async () => {
  pool = createPool(testDbUrl(), 10);
  redis = createRedis(redisUrl());
  await pool.query('CREATE TABLE IF NOT EXISTS test_state (id text PRIMARY KEY)');
});

afterAll(async () => {
  await pool.end();
  redis.disconnect();
});

beforeEach(async () => {
  await pool.query('TRUNCATE outbox, inbox, test_state');
});

describe('outbox', () => {
  it('writes the event together with the state change or not at all', async () => {
    await expect(
      tx(pool, async (client) => {
        await client.query(`INSERT INTO test_state (id) VALUES ('a')`);
        await addEvent(client, 'registration', { type: 'Thing', aggregateId: 'a', payload: {} }, new Date());
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect((await pool.query('SELECT 1 FROM test_state')).rowCount).toBe(0);
    expect((await pool.query('SELECT 1 FROM outbox')).rowCount).toBe(0);

    await tx(pool, async (client) => {
      await client.query(`INSERT INTO test_state (id) VALUES ('b')`);
      await addEvent(client, 'registration', { type: 'Thing', aggregateId: 'b', payload: {} }, new Date());
    });
    expect((await pool.query('SELECT 1 FROM test_state')).rowCount).toBe(1);
    expect((await pool.query('SELECT 1 FROM outbox')).rowCount).toBe(1);
  });

  it('publishes every row once when several relays run at the same time', async () => {
    const stream = `test.stream.${randomUUID()}`;
    await tx(pool, async (client) => {
      for (let i = 0; i < 25; i += 1) {
        await addEvent(client, 'registration', { type: 'Thing', aggregateId: `agg-${i}`, payload: { i } }, new Date());
      }
    });
    const opts = { pool, redis, producer: 'registration', stream, batchSize: 10 };
    const counts = await Promise.all([relayOnce(opts), relayOnce(opts), relayOnce(opts)]);
    expect(counts.reduce((a, b) => a + b, 0)).toBe(25);
    expect(await redis.xlen(stream)).toBe(25);
    const entries = (await redis.xrange(stream, '-', '+')) as [string, string[]][];
    const ids = new Set(entries.map(([, fields]) => (JSON.parse(fields[1] ?? '{}') as { eventId: string }).eventId));
    expect(ids.size).toBe(25);
    const unpublished = await pool.query('SELECT 1 FROM outbox WHERE published_at IS NULL');
    expect(unpublished.rowCount).toBe(0);
    await redis.del(stream);
  });

  it('keeps unpublished rows when redis fails, so nothing is lost', async () => {
    await tx(pool, async (client) => {
      await addEvent(client, 'registration', { type: 'Thing', aggregateId: 'x', payload: {} }, new Date());
    });
    const brokenRedis = { pipeline: () => ({ xadd: () => undefined, exec: async () => [[new Error('down'), null]] }) };
    await expect(
      relayOnce({ pool, redis: brokenRedis as unknown as Redis, producer: 'registration', stream: 's' }),
    ).rejects.toThrow('down');
    const pending = await pool.query('SELECT 1 FROM outbox WHERE published_at IS NULL');
    expect(pending.rowCount).toBe(1);
  });
});

describe('logger', () => {
  it('can be created', () => {
    expect(createLogger('test')).toBeDefined();
  });
});

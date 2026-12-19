import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createPool, type Pool } from '../../src/common/db.js';
import { buildEnvelope, type EventEnvelope } from '../../src/common/events.js';
import { processOnce } from '../../src/common/inbox.js';
import { createLogger } from '../../src/common/logger.js';
import { createRedis, type Redis } from '../../src/common/redis.js';
import { redisUrl } from '../../src/common/services.js';
import { dlqName, startConsumer } from '../../src/common/streams.js';
import { sleep } from '../../src/common/util.js';
import { testDbUrl } from '../setup/env.js';

let pool: Pool;
let redis: Redis;
const logger = createLogger('test');

async function publish(stream: string, envelope: EventEnvelope): Promise<void> {
  await redis.xadd(stream, '*', 'data', JSON.stringify(envelope));
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await check()) {
      return;
    }
    await sleep(50);
  }
  throw new Error('timed out waiting');
}

beforeAll(async () => {
  pool = createPool(testDbUrl(), 10);
  redis = createRedis(redisUrl());
  await pool.query('CREATE TABLE IF NOT EXISTS test_effects (event_id text PRIMARY KEY, n int NOT NULL DEFAULT 0)');
});

afterAll(async () => {
  await pool.end();
  redis.disconnect();
});

beforeEach(async () => {
  await pool.query('TRUNCATE inbox, test_effects');
});

function applyEffect(envelope: EventEnvelope, failTimes = { n: 0 }) {
  return processOnce(pool, 'test-consumer', envelope, async (client) => {
    if (failTimes.n > 0) {
      failTimes.n -= 1;
      throw new Error('handler failure');
    }
    await client.query(
      `INSERT INTO test_effects (event_id, n) VALUES ($1, 1)
       ON CONFLICT (event_id) DO UPDATE SET n = test_effects.n + 1`,
      [envelope.eventId],
    );
  });
}

describe('inbox', () => {
  it('applies an event once even when it is processed twice at the same time', async () => {
    const envelope = buildEnvelope('registration', { type: 'Thing', aggregateId: 'a', payload: {} }, new Date());
    const results = await Promise.all([applyEffect(envelope), applyEffect(envelope)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const row = await pool.query('SELECT n FROM test_effects WHERE event_id = $1', [envelope.eventId]);
    expect(row.rows[0].n).toBe(1);
  });

  it('rolls back the inbox row when the handler fails, so a retry still works', async () => {
    const envelope = buildEnvelope('registration', { type: 'Thing', aggregateId: 'a', payload: {} }, new Date());
    await expect(applyEffect(envelope, { n: 1 })).rejects.toThrow('handler failure');
    expect(await applyEffect(envelope)).toBe(true);
  });
});

describe('stream consumer', () => {
  it('handles a duplicated message once and redelivers a failed one', async () => {
    const stream = `test.stream.${randomUUID()}`;
    const group = `group-${randomUUID()}`;
    const dup = buildEnvelope('registration', { type: 'Thing', aggregateId: 'dup', payload: {} }, new Date());
    const flaky = buildEnvelope('registration', { type: 'Thing', aggregateId: 'flaky', payload: {} }, new Date());
    await publish(stream, dup);
    await publish(stream, dup);
    await publish(stream, flaky);
    const failTimes = { n: 1 };
    const consumer = startConsumer({
      redis,
      stream,
      group,
      consumer: 'c1',
      logger,
      blockMs: 100,
      claimIdleMs: 200,
      claimEveryMs: 100,
      handler: async (event) => {
        await applyEffect(event, event.eventId === flaky.eventId ? failTimes : { n: 0 });
      },
    });
    await waitFor(async () => (await pool.query('SELECT 1 FROM test_effects')).rowCount === 2);
    await sleep(300);
    await consumer.stop();
    const rows = await pool.query('SELECT event_id, n FROM test_effects');
    expect(rows.rows.every((r) => r.n === 1)).toBe(true);
    const pending = (await redis.xpending(stream, group)) as [number, ...unknown[]];
    expect(pending[0]).toBe(0);
    await redis.del(stream, dlqName(group));
  });

  it('moves a message that keeps failing to the dead-letter stream', async () => {
    const stream = `test.stream.${randomUUID()}`;
    const group = `group-${randomUUID()}`;
    const poison = buildEnvelope('registration', { type: 'Poison', aggregateId: 'p', payload: {} }, new Date());
    await publish(stream, poison);
    const consumer = startConsumer({
      redis,
      stream,
      group,
      consumer: 'c1',
      logger,
      blockMs: 100,
      claimIdleMs: 100,
      claimEveryMs: 100,
      maxDeliveries: 3,
      handler: async () => {
        throw new Error('always fails');
      },
    });
    await waitFor(async () => (await redis.xlen(dlqName(group))) === 1);
    await consumer.stop();
    const pending = (await redis.xpending(stream, group)) as [number, ...unknown[]];
    expect(pending[0]).toBe(0);
    await redis.del(stream, dlqName(group));
  });
});

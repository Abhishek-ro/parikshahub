import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildEnvelope, type EventEnvelope } from '../../src/common/events.js';
import { createLogger } from '../../src/common/logger.js';
import { listParked, parkedName, replayParked } from '../../src/common/parked.js';
import { createRedis, type Redis } from '../../src/common/redis.js';
import { redisUrl } from '../../src/common/services.js';
import { dlqName, startConsumer } from '../../src/common/streams.js';
import { sleep } from '../../src/common/util.js';
import { applyVersionPolicy, type VersionPolicies } from '../../src/common/versions.js';

let redis: Redis;
const logger = createLogger('test');

beforeAll(() => {
  redis = createRedis(redisUrl());
});

afterAll(() => {
  redis.disconnect();
});

function thing(version: number, payload: Record<string, unknown>): EventEnvelope {
  return buildEnvelope('registration', { type: 'Thing', version, aggregateId: 'a', payload }, new Date());
}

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

describe('version policy', () => {
  const policies: VersionPolicies = {
    Thing: {
      current: 3,
      upcasters: {
        1: (p) => ({ ...p, b: 1 }),
        2: (p) => ({ ...p, c: 2 }),
      },
    },
  };

  it('leaves a type without a policy alone', () => {
    const event = buildEnvelope('x', { type: 'Other', version: 9, aggregateId: 'a', payload: {} }, new Date());
    expect(applyVersionPolicy(event, policies)).toEqual({ kind: 'handle', envelope: event });
  });

  it('hands over an event of the current version as it is', () => {
    const event = thing(3, { a: 1 });
    expect(applyVersionPolicy(event, policies)).toEqual({ kind: 'handle', envelope: event });
  });

  it('upgrades an old event one version at a time and does not change the original', () => {
    const event = thing(1, { a: 1 });
    const decision = applyVersionPolicy(event, policies);
    expect(decision.kind).toBe('handle');
    if (decision.kind === 'handle') {
      expect(decision.envelope.version).toBe(3);
      expect(decision.envelope.payload).toEqual({ a: 1, b: 1, c: 2 });
      expect(decision.envelope.eventId).toBe(event.eventId);
    }
    expect(event.version).toBe(1);
    expect(event.payload).toEqual({ a: 1 });
  });

  it('parks an event newer than the consumer knows', () => {
    expect(applyVersionPolicy(thing(4, {}), policies)).toEqual({ kind: 'park', knownVersion: 3 });
  });

  it('calls an old event broken when a step has no upcaster', () => {
    const decision = applyVersionPolicy(thing(1, {}), { Thing: { current: 2 } });
    expect(decision.kind).toBe('broken');
    if (decision.kind === 'broken') {
      expect(decision.reason).toContain('no upcaster from version 1');
    }
  });

  it('calls an old event broken when its upcaster throws', () => {
    const decision = applyVersionPolicy(thing(1, {}), {
      Thing: {
        current: 2,
        upcasters: {
          1: () => {
            throw new Error('bad shape');
          },
        },
      },
    });
    expect(decision.kind).toBe('broken');
  });
});

describe('consumer with versions', () => {
  it('upgrades old events, parks newer ones, and handles the parked one after an upgrade', async () => {
    const stream = `test.versions.${randomUUID()}`;
    const group = `group-${randomUUID()}`;
    const seen: EventEnvelope[] = [];
    const common = { redis, stream, group, logger, blockMs: 100, claimIdleMs: 200, claimEveryMs: 100 };

    const oldEvent = thing(1, { name: 'Asha Verma' });
    const currentEvent = thing(2, { firstName: 'Ravi', lastName: 'Kumar' });
    const newerEvent = thing(3, { firstName: 'Neha', lastName: 'Rao', city: 'Pune' });
    await publish(stream, oldEvent);
    await publish(stream, currentEvent);
    await publish(stream, newerEvent);

    const first = startConsumer({
      ...common,
      consumer: 'v2-consumer',
      versions: {
        Thing: {
          current: 2,
          upcasters: {
            1: (p) => {
              const [firstName, ...rest] = String(p.name).split(' ');
              return { firstName, lastName: rest.join(' ') };
            },
          },
        },
      },
      handler: async (event) => {
        seen.push(event);
      },
    });

    await waitFor(async () => seen.length === 2 && (await redis.xlen(parkedName(group))) === 1);
    await first.stop();

    expect(seen.map((e) => e.eventId)).toEqual([oldEvent.eventId, currentEvent.eventId]);
    expect(seen.every((e) => e.version === 2)).toBe(true);
    expect(seen[0]?.payload).toEqual({ firstName: 'Asha', lastName: 'Verma' });
    expect(await redis.xlen(dlqName(group))).toBe(0);
    const pending = (await redis.xpending(stream, group)) as [number, ...unknown[]];
    expect(pending[0]).toBe(0);

    const parked = await listParked(redis, group);
    expect(parked).toHaveLength(1);
    expect(parked[0]).toMatchObject({ type: 'Thing', version: 3, knownVersion: 2, sourceStream: stream, eventId: newerEvent.eventId });

    expect(await replayParked(redis, group)).toBe(1);
    expect(await redis.xlen(parkedName(group))).toBe(0);

    const second = startConsumer({
      ...common,
      consumer: 'v3-consumer',
      versions: { Thing: { current: 3 } },
      handler: async (event) => {
        seen.push(event);
      },
    });
    await waitFor(async () => seen.length === 3);
    await second.stop();

    expect(seen[2]?.eventId).toBe(newerEvent.eventId);
    expect(seen[2]?.version).toBe(3);
    expect(seen[2]?.payload).toEqual({ firstName: 'Neha', lastName: 'Rao', city: 'Pune' });
    await redis.del(stream, dlqName(group), parkedName(group));
  });

  it('parks it again when the consumer is still too old at replay time', async () => {
    const stream = `test.versions.${randomUUID()}`;
    const group = `group-${randomUUID()}`;
    const seen: EventEnvelope[] = [];
    await publish(stream, thing(5, { anything: true }));
    const consumer = startConsumer({
      redis,
      stream,
      group,
      consumer: 'c1',
      logger,
      blockMs: 100,
      versions: { Thing: { current: 2 } },
      handler: async (event) => {
        seen.push(event);
      },
    });
    await waitFor(async () => (await redis.xlen(parkedName(group))) === 1);
    expect(await replayParked(redis, group)).toBe(1);
    await waitFor(async () => (await redis.xlen(parkedName(group))) === 1);
    await consumer.stop();
    expect(seen).toHaveLength(0);
    await redis.del(stream, dlqName(group), parkedName(group));
  });

  it('sends an old event with no way to upgrade it to the dead-letter stream', async () => {
    const stream = `test.versions.${randomUUID()}`;
    const group = `group-${randomUUID()}`;
    const seen: EventEnvelope[] = [];
    await publish(stream, thing(1, {}));
    const consumer = startConsumer({
      redis,
      stream,
      group,
      consumer: 'c1',
      logger,
      blockMs: 100,
      versions: { Thing: { current: 2 } },
      handler: async (event) => {
        seen.push(event);
      },
    });
    await waitFor(async () => (await redis.xlen(dlqName(group))) === 1);
    await consumer.stop();
    expect(seen).toHaveLength(0);
    const entries = await redis.xrange(dlqName(group), '-', '+');
    expect(JSON.stringify(entries)).toContain('no upcaster from version 1');
    await redis.del(stream, dlqName(group), parkedName(group));
  });
});

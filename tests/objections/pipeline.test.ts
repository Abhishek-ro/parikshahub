import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createLogger } from '../../src/common/logger.js';
import { FsObjectStore } from '../../src/common/objectStore.js';
import { relayOnce } from '../../src/common/outbox.js';
import { createRedis } from '../../src/common/redis.js';
import { redisUrl } from '../../src/common/services.js';
import { startConsumer } from '../../src/common/streams.js';
import { sleep } from '../../src/common/util.js';
import { startHarness, type Harness } from '../helpers/harness.js';
import { rollOf, startScoringHarness, type ScoringHarness } from '../helpers/scoringHarness.js';

const KEY = ['A', 'B', 'C', 'D', 'A', 'B', 'C', 'D', 'A', 'B'];

let dir: string;
let store: FsObjectStore;
let redis: Redis;
let reg: Harness;
let sc: ScoringHarness;
let stops: (() => Promise<void>)[] = [];

async function waitFor(check: () => Promise<boolean>, label: string, timeoutMs = 20000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await check()) {
      return;
    }
    await sleep(40);
  }
  throw new Error(`timed out waiting for ${label}`);
}

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parikshahub-objpipe-'));
  store = new FsObjectStore(dir);
  redis = createRedis(redisUrl());
  reg = undefined as unknown as Harness;
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  redis.disconnect();
});

beforeEach(async () => {
  reg = await startHarness();
  await reg.resetState();
  sc = await startScoringHarness({ store });
  await sc.resetState();
});

afterEach(async () => {
  for (const stop of stops) {
    await stop().catch(() => undefined);
  }
  stops = [];
  await sc.close().catch(() => undefined);
  await reg.close().catch(() => undefined);
});

describe('scenario 9: objection from raise to refund across both services', () => {
  it('moves an objection through Redis streams in both directions and refunds exactly once, even when every event is delivered again', async () => {
    const scoringStream = `test.objections.scoring.${randomUUID()}`;
    const registrationStream = `test.objections.registration.${randomUUID()}`;
    const logger = createLogger('test');

    const toRegistration = startConsumer({
      redis,
      stream: scoringStream,
      group: 'registration',
      consumer: 'test-reg',
      logger,
      blockMs: 100,
      handler: async (event) => {
        await reg.refunds.handleScoringEvent(event);
      },
    });
    const toScoring = startConsumer({
      redis,
      stream: registrationStream,
      group: 'scoring',
      consumer: 'test-sc',
      logger,
      blockMs: 100,
      handler: async (event) => {
        await sc.objections.handleRegistrationEvent(event);
      },
    });
    stops.push(async () => {
      await toRegistration.stop();
      await toScoring.stop();
      await redis.del(scoringStream, registrationStream);
    });
    const relayScoring = () => relayOnce({ pool: sc.pool, redis, producer: 'scoring', stream: scoringStream });
    const relayRegistration = () => relayOnce({ pool: reg.pool, redis, producer: 'registration', stream: registrationStream });

    const { applicantId, token: regToken } = await reg.register();
    await sc.addCandidate(rollOf(1), 1, 1, applicantId);
    const key = await sc.api('POST', '/admin/keys/initial', {
      token: sc.adminToken(),
      body: { reason: 'official key', shifts: [{ shift: 1, answers: KEY }] },
    });
    expect(key.status).toBe(201);

    const raised = await sc.api('POST', '/objections', {
      token: sc.tokenFor(applicantId, 'candidate'),
      body: { questionNo: 4, claimedAnswer: 'C', reason: 'both C and D are defensible' },
    });
    expect(raised.status).toBe(201);
    const objectionId = raised.json.id as string;

    await relayScoring();
    await waitFor(
      async () => (await reg.pool.query('SELECT 1 FROM objections WHERE id = $1', [objectionId])).rowCount === 1,
      'registration to learn about the objection',
    );

    const start = await reg.api('POST', `/objections/${objectionId}/fee-payment`, { token: regToken });
    expect(start.status).toBe(202);
    await reg.gw('POST', `/control/pay/${start.json.paymentId}`, { outcome: 'SUCCEEDED' });
    await relayRegistration();
    await waitFor(
      async () => (await sc.pool.query(`SELECT 1 FROM objections WHERE id = $1 AND status = 'PAID'`, [objectionId])).rowCount === 1,
      'scoring to see the paid fee',
    );

    const ruled = await sc.api('POST', `/admin/objections/${objectionId}/ruling`, {
      token: sc.tokenFor('reviewer-1', 'reviewer'),
      body: { decision: 'UPHOLD', note: 'question 4 has two correct options' },
    });
    expect(ruled.status).toBe(201);
    await relayScoring();
    await waitFor(
      async () => (await reg.pool.query('SELECT 1 FROM refunds WHERE objection_id = $1', [objectionId])).rowCount === 1,
      'registration to queue the refund',
    );

    await sc.pool.query('UPDATE outbox SET published_at = NULL');
    await relayScoring();
    await relayScoring();
    await sleep(600);
    expect((await reg.pool.query('SELECT count(*)::int AS n FROM refunds')).rows[0].n).toBe(1);

    await reg.refunds.sweepOnce();
    await reg.refunds.sweepOnce();
    expect((await reg.pool.query('SELECT status FROM refunds')).rows[0].status).toBe('SUCCEEDED');
    const ledger = (await reg.gw('GET', '/control/ledger')).json;
    expect(ledger.refunds[start.json.paymentId]).toBe(1);
    expect(ledger.charges[applicantId]).toBe(1);
    expect(await reg.events('RefundIssued', objectionId)).toHaveLength(1);

    expect((await reg.api('GET', '/admin/audit/refunds', { token: reg.tokenFor('a', 'admin') })).json.ok).toBe(true);
    expect((await sc.api('GET', '/admin/audit/objections', { token: sc.adminToken() })).json.ok).toBe(true);
    const mine = await reg.api('GET', `/applicants/${applicantId}/refunds`, { token: regToken });
    expect(mine.json).toEqual([expect.objectContaining({ objectionId, status: 'SUCCEEDED' })]);
  });

  it('gives a rejected objection no refund and keeps the fee', async () => {
    const scoringStream = `test.objections.scoring.${randomUUID()}`;
    const registrationStream = `test.objections.registration.${randomUUID()}`;
    const logger = createLogger('test');
    const toRegistration = startConsumer({
      redis,
      stream: scoringStream,
      group: 'registration',
      consumer: 'test-reg',
      logger,
      blockMs: 100,
      handler: async (event) => {
        await reg.refunds.handleScoringEvent(event);
      },
    });
    const toScoring = startConsumer({
      redis,
      stream: registrationStream,
      group: 'scoring',
      consumer: 'test-sc',
      logger,
      blockMs: 100,
      handler: async (event) => {
        await sc.objections.handleRegistrationEvent(event);
      },
    });
    stops.push(async () => {
      await toRegistration.stop();
      await toScoring.stop();
      await redis.del(scoringStream, registrationStream);
    });
    const relayScoring = () => relayOnce({ pool: sc.pool, redis, producer: 'scoring', stream: scoringStream });
    const relayRegistration = () => relayOnce({ pool: reg.pool, redis, producer: 'registration', stream: registrationStream });

    const { applicantId, token: regToken } = await reg.register();
    await sc.addCandidate(rollOf(1), 1, 1, applicantId);
    await sc.api('POST', '/admin/keys/initial', {
      token: sc.adminToken(),
      body: { reason: 'official key', shifts: [{ shift: 1, answers: KEY }] },
    });
    const raised = await sc.api('POST', '/objections', {
      token: sc.tokenFor(applicantId, 'candidate'),
      body: { questionNo: 2, reason: 'I think the key is wrong here' },
    });
    const objectionId = raised.json.id as string;
    await relayScoring();
    await waitFor(
      async () => (await reg.pool.query('SELECT 1 FROM objections WHERE id = $1', [objectionId])).rowCount === 1,
      'registration to learn about the objection',
    );
    const start = await reg.api('POST', `/objections/${objectionId}/fee-payment`, { token: regToken });
    await reg.gw('POST', `/control/pay/${start.json.paymentId}`, { outcome: 'SUCCEEDED' });
    await relayRegistration();
    await waitFor(
      async () => (await sc.pool.query(`SELECT 1 FROM objections WHERE id = $1 AND status = 'PAID'`, [objectionId])).rowCount === 1,
      'scoring to see the paid fee',
    );
    const ruled = await sc.api('POST', `/admin/objections/${objectionId}/ruling`, {
      token: sc.tokenFor('reviewer-1', 'reviewer'),
      body: { decision: 'REJECT', note: 'the key is correct' },
    });
    expect(ruled.status).toBe(201);
    await relayScoring();
    await waitFor(
      async () => (await reg.pool.query(`SELECT 1 FROM objections WHERE id = $1 AND status = 'REJECTED'`, [objectionId])).rowCount === 1,
      'registration to learn about the rejection',
    );
    await reg.refunds.sweepOnce();
    expect((await reg.pool.query('SELECT count(*)::int AS n FROM refunds')).rows[0].n).toBe(0);
    expect((await reg.gw('GET', '/control/ledger')).json.refundTotal).toBe(0);
    expect((await reg.api('GET', '/admin/audit/refunds', { token: reg.tokenFor('a', 'admin') })).json.ok).toBe(true);
  });
});

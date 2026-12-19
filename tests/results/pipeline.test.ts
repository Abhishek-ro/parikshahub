import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildEnvelope } from '../../src/common/events.js';
import { createLogger } from '../../src/common/logger.js';
import { FsObjectStore } from '../../src/common/objectStore.js';
import { relayOnce } from '../../src/common/outbox.js';
import { createRedis } from '../../src/common/redis.js';
import { redisUrl } from '../../src/common/services.js';
import { startConsumer } from '../../src/common/streams.js';
import { sleep } from '../../src/common/util.js';
import { rollOf, startResultsHarness, type ResultsHarness } from '../helpers/resultsHarness.js';
import { startScoringHarness, type ScoringHarness } from '../helpers/scoringHarness.js';

const KEY = ['A', 'B', 'C', 'D', 'A', 'B', 'C', 'D', 'A', 'B'];

let dir: string;
let store: FsObjectStore;
let redis: Redis;
let scoring: ScoringHarness | null = null;
let results: ResultsHarness;
let stops: (() => Promise<void>)[] = [];

async function waitFor(check: () => Promise<boolean>, timeoutMs = 20000, label = 'condition'): Promise<void> {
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
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parikshahub-pipe-'));
  store = new FsObjectStore(dir);
  redis = createRedis(redisUrl());
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  redis.disconnect();
});

beforeEach(async () => {
  scoring = await startScoringHarness({ store });
  await scoring.resetState();
  results = await startResultsHarness();
  await results.resetState();
});

afterEach(async () => {
  for (const stop of stops) {
    await stop().catch(() => undefined);
  }
  stops = [];
  if (scoring) {
    await scoring.close().catch(() => undefined);
    scoring = null;
  }
  await results.close();
});

describe('scoring to results through Redis streams, then the scoring side is stopped', () => {
  it('carries scores, a key revision and a correction to the results service, which keeps answering with scoring gone', async () => {
    const sc = scoring as ScoringHarness;
    const batch = (await sc.pool.query(`INSERT INTO scan_batches (hub_id, batch_ref) VALUES ('hub-p', $1) RETURNING id`, [randomUUID()])).rows[0].id;
    const dobs = new Map<string, string>();
    const total = 18;
    for (let i = 1; i <= total; i += 1) {
      const shift = (i % 3) + 1;
      await sc.addCandidate(rollOf(i), shift);
      const answers = KEY.map((k, q) => (q < i % 10 ? k : q % 2 ? 'D' : null));
      await sc.pool.query(
        `INSERT INTO sheets (batch_id, sheet_no, content_hash, object_key, byte_size, status, roll_no, shift, answers, read_at)
         VALUES ($1, $2, $3, 'k', 1, 'READ', $4, $5, $6::jsonb, now())`,
        [batch, i, randomUUID(), rollOf(i), shift, JSON.stringify(answers)],
      );
      dobs.set(rollOf(i), `199${i % 10}-0${(i % 9) + 1}-1${i % 9}`);
    }
    const applicants = await sc.pool.query(`SELECT roll_no, applicant_id FROM candidates`);
    for (const row of applicants.rows) {
      await results.service.handleRegistrationEvent(
        buildEnvelope(
          'registration',
          { type: 'ApplicationCompleted', aggregateId: row.applicant_id, payload: { applicantId: row.applicant_id, dateOfBirth: dobs.get(row.roll_no), fullName: 'x' } },
          new Date(),
        ),
      );
    }

    const key = await sc.api('POST', '/admin/keys/initial', {
      token: sc.adminToken(),
      body: { reason: 'official key', shifts: [1, 2, 3].map((shift) => ({ shift, answers: KEY })) },
    });
    expect(key.status).toBe(201);
    await sc.marks.scoreAll();
    await sc.marks.advanceRuns();

    const stream = `test.results.${randomUUID()}`;
    const consumer = startConsumer({
      redis,
      stream,
      group: 'results',
      consumer: 'test-1',
      logger: createLogger('test'),
      blockMs: 200,
      handler: async (event) => {
        await results.service.handleScoringEvent(event);
      },
    });
    stops.push(async () => {
      await consumer.stop();
      await redis.del(stream);
    });
    const relay = () => relayOnce({ pool: sc.pool, redis, producer: 'scoring', stream });
    await relay();
    await waitFor(async () => {
      const r = await results.pool.query(`SELECT (SELECT count(*) FROM staged_scores)::int AS s, (SELECT count(*) FROM revision_runs WHERE applied_at IS NOT NULL)::int AS a`);
      return r.rows[0].s === total && r.rows[0].a === 1;
    }, 20000, 'first normalisation to arrive');

    const ready = await results.api('GET', '/admin/results/readiness', { token: results.adminToken() });
    expect(ready.json).toMatchObject({ canStage: true, stagedScores: total, expectedCandidates: total, openKeyRuns: 0 });

    const t1 = new Date(results.clock.now().getTime() + 60_000).toISOString();
    expect((await results.api('POST', '/admin/results/revisions', { token: results.adminToken(), body: { publishAt: t1, reason: 'first publication' } })).status).toBe(201);

    const revised = await sc.api('POST', '/admin/keys/revisions', {
      token: sc.adminToken(),
      body: { reason: 'objection upheld', changes: [{ shift: 2, question: 1, answer: 'B' }, { shift: 2, question: 2, dropped: true }] },
    });
    expect(revised.status).toBe(201);
    await sc.marks.scoreAll();
    await sc.marks.advanceRuns();
    expect((await sc.api('GET', '/admin/audit/scoring', { token: sc.adminToken() })).json.ok).toBe(true);
    await relay();
    await waitFor(async () => {
      const r = await results.pool.query(`SELECT (SELECT count(*) FROM staged_scores WHERE norm_version = 2)::int AS s, (SELECT count(*) FROM revision_runs WHERE applied_at IS NULL)::int AS open`);
      return r.rows[0].s === total && r.rows[0].open === 0;
    }, 20000, 'second normalisation to arrive');

    const expectedRows = await sc.pool.query(
      `SELECT ns.roll_no, ns.norm_version, ns.raw_quarters, ns.normalised::text AS normalised
       FROM normalised_scores ns ORDER BY ns.norm_version, ns.roll_no`,
    );
    const expected = (version: number) => new Map(expectedRows.rows.filter((r) => r.norm_version === version).map((r) => [r.roll_no as string, r]));
    expect(expected(1).size).toBe(total);
    expect(expected(2).size).toBe(total);
    const changed = [...expected(2)].filter(([roll, r]) => r.raw_quarters !== (expected(1).get(roll) as any).raw_quarters);
    expect(changed.length).toBeGreaterThan(0);

    const t2 = new Date(new Date(t1).getTime() + 600_000).toISOString();
    const second = await results.api('POST', '/admin/results/revisions', { token: results.adminToken(), body: { publishAt: t2, reason: 'key revision after objections' } });
    expect(second.status).toBe(201);
    expect(second.json.revision).toBe(2);

    await scoring?.close();
    scoring = null;

    expect((await results.api('GET', `/results/lookup?rollNo=${rollOf(1)}&dob=${dobs.get(rollOf(1))}`)).status).toBe(404);
    for (const [revision, at] of [[1, t1], [2, t2]] as const) {
      results.clock.set(new Date(at));
      for (let i = 1; i <= total; i += 1) {
        const got = await results.api('GET', `/results/lookup?rollNo=${rollOf(i)}&dob=${dobs.get(rollOf(i))}`);
        const want = expected(revision).get(rollOf(i)) as any;
        expect(got.status, rollOf(i)).toBe(200);
        expect(got.json.revision).toBe(revision);
        expect(got.json.normalisedMarks, rollOf(i)).toBe(want.normalised);
        expect(got.json.rawMarks, rollOf(i)).toBe((want.raw_quarters / 4).toFixed(2));
      }
    }
    const audit = await results.api('GET', '/admin/audit/results', { token: results.adminToken() });
    expect(audit.json).toMatchObject({ ok: true, revisions: 2, openKeyRuns: 0 });
    await results.service.announceDue();
    expect((await results.events('ResultsPublished')).map((e) => e.payload.revision)).toEqual([1, 2]);
  }, 90000);
});

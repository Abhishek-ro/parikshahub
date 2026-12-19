import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildEnvelope } from '../../src/common/events.js';
import { FsObjectStore } from '../../src/common/objectStore.js';
import { sleep } from '../../src/common/util.js';
import { rollOf, startScoringHarness, type ScoringHarness } from '../helpers/scoringHarness.js';

const KEY = ['A', 'B', 'C', 'D', 'A', 'B', 'C', 'D', 'A', 'B'];

let dir: string;
let store: FsObjectStore;
let h: ScoringHarness;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parikshahub-objection-'));
  store = new FsObjectStore(dir);
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  h = await startScoringHarness({ store });
  await h.resetState();
});

afterEach(async () => {
  await h.close();
});

async function publishKey(): Promise<void> {
  const res = await h.api('POST', '/admin/keys/initial', {
    token: h.adminToken(),
    body: { reason: 'official key', shifts: [1, 2].map((shift) => ({ shift, answers: KEY })) },
  });
  expect(res.status).toBe(201);
}

async function candidate(n: number, shift = 1): Promise<{ applicantId: string; token: string }> {
  const applicantId = await h.addCandidate(rollOf(n), shift);
  return { applicantId, token: h.tokenFor(applicantId, 'candidate') };
}

function feePaid(objectionId: string, applicantId: string, paymentId = randomUUID()) {
  return buildEnvelope(
    'registration',
    {
      type: 'ObjectionFeePaid',
      aggregateId: objectionId,
      payload: { applicantId, objectionId, paymentId, amountPaise: 10000 },
    },
    new Date(),
  );
}

async function raise(token: string, questionNo = 3): Promise<{ status: number; json: any }> {
  return h.api('POST', '/objections', { token, body: { questionNo, claimedAnswer: 'B', reason: 'option B is also correct' } });
}

async function paidObjection(n = 1): Promise<{ id: string; applicantId: string; token: string }> {
  const c = await candidate(n);
  const res = await raise(c.token);
  expect(res.status).toBe(201);
  await h.objections.handleRegistrationEvent(feePaid(res.json.id, c.applicantId));
  return { id: res.json.id, ...c };
}

const reviewer = () => h.tokenFor('reviewer-1', 'reviewer');

describe('scenario 9: raising an objection', () => {
  it('records one objection per candidate and question, and says so once in the outbox', async () => {
    await publishKey();
    const c = await candidate(1);
    const first = await raise(c.token);
    expect(first.status).toBe(201);
    expect(first.json).toMatchObject({ status: 'AWAITING_FEE', questionNo: 3, shift: 1, rollNo: rollOf(1) });
    const again = await raise(c.token);
    expect(again.status).toBe(200);
    expect(again.json.id).toBe(first.json.id);
    expect(await h.events('ObjectionRaised')).toHaveLength(1);

    const other = await raise(c.token, 4);
    expect(other.status).toBe(201);
    expect(await h.events('ObjectionRaised')).toHaveLength(2);
  });

  it('makes one row and one event when the same objection is sent ten times at once', async () => {
    await publishKey();
    const c = await candidate(1);
    const results = await Promise.all(Array.from({ length: 10 }, () => raise(c.token)));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 200)).toHaveLength(9);
    expect(new Set(results.map((r) => r.json.id)).size).toBe(1);
    expect(await h.events('ObjectionRaised')).toHaveLength(1);
    expect((await h.pool.query('SELECT count(*)::int AS n FROM objections')).rows[0].n).toBe(1);
  });

  it('refuses a question the shift does not have, a missing key, an unknown candidate and the wrong role', async () => {
    const c = await candidate(1);
    const early = await raise(c.token);
    expect(early.status).toBe(409);
    expect(early.json.code).toBe('no_key');

    await publishKey();
    const far = await raise(c.token, 11);
    expect(far.status).toBe(422);
    expect(far.json.code).toBe('bad_question');

    const stranger = h.tokenFor(randomUUID(), 'candidate');
    expect((await raise(stranger)).status).toBe(404);
    expect((await raise(reviewer())).status).toBe(403);
    expect((await h.api('POST', '/objections', { body: { questionNo: 3, reason: 'no token here' } })).status).toBe(401);
    expect((await h.api('POST', '/objections', { token: c.token, body: { questionNo: 0, reason: 'bad' } })).status).toBe(400);
    expect(await h.events('ObjectionRaised')).toHaveLength(0);
  });

  it('shows a candidate only their own objections', async () => {
    await publishKey();
    const a = await candidate(1);
    const b = await candidate(2);
    await raise(a.token, 1);
    await raise(a.token, 2);
    await raise(b.token, 1);
    const mine = await h.api('GET', '/objections/mine', { token: a.token });
    expect(mine.json).toHaveLength(2);
    expect(mine.json.every((o: any) => o.rollNo === rollOf(1))).toBe(true);
    const all = await h.api('GET', '/admin/objections?status=AWAITING_FEE', { token: reviewer() });
    expect(all.json).toHaveLength(3);
    expect((await h.api('GET', '/admin/objections', { token: a.token })).status).toBe(403);
  });
});

describe('scenario 9: the fee and the ruling', () => {
  it('waits for the fee and then takes the payment event once however often it arrives', async () => {
    await publishKey();
    const c = await candidate(1);
    const created = await raise(c.token);
    const id = created.json.id;

    const early = await h.api('POST', `/admin/objections/${id}/ruling`, {
      token: reviewer(),
      body: { decision: 'UPHOLD', note: 'looks right to me' },
    });
    expect(early.status).toBe(409);
    expect(early.json.code).toBe('fee_unpaid');

    const paymentId = randomUUID();
    const event = feePaid(id, c.applicantId, paymentId);
    await h.objections.handleRegistrationEvent(event);
    await h.objections.handleRegistrationEvent(event);
    await h.objections.handleRegistrationEvent(feePaid(id, c.applicantId, paymentId));
    const row = (await h.pool.query('SELECT status, fee_payment_id, fee_paise FROM objections')).rows[0];
    expect(row).toMatchObject({ status: 'PAID', fee_payment_id: paymentId, fee_paise: 10000 });

    await expect(h.objections.handleRegistrationEvent(feePaid(id, c.applicantId))).rejects.toThrow();
    await expect(h.objections.handleRegistrationEvent(feePaid(randomUUID(), c.applicantId))).rejects.toThrow();
  });

  it('upholds once, answers the same ruling again without a second event and refuses the opposite ruling', async () => {
    await publishKey();
    const { id } = await paidObjection();
    const body = { decision: 'UPHOLD', note: 'the key was wrong for question 3' };
    const first = await h.api('POST', `/admin/objections/${id}/ruling`, { token: reviewer(), body });
    expect(first.status).toBe(201);
    expect(first.json).toMatchObject({ status: 'UPHELD', ruledBy: 'reviewer-1', replay: false });

    const second = await h.api('POST', `/admin/objections/${id}/ruling`, { token: h.adminToken(), body });
    expect(second.status).toBe(200);
    expect(second.json.replay).toBe(true);

    const opposite = await h.api('POST', `/admin/objections/${id}/ruling`, {
      token: reviewer(),
      body: { decision: 'REJECT', note: 'changed my mind' },
    });
    expect(opposite.status).toBe(409);
    expect(opposite.json.code).toBe('already_ruled');

    expect(await h.events('ObjectionUpheld')).toHaveLength(1);
    expect(await h.events('ObjectionRejected')).toHaveLength(0);
    const event = (await h.events('ObjectionUpheld'))[0];
    expect(event?.payload).toMatchObject({ objectionId: id, paymentId: expect.any(String), amountPaise: 10000 });
  });

  it('lets exactly one of ten competing rulings win', async () => {
    await publishKey();
    const { id } = await paidObjection();
    const holder = await h.pool.connect();
    await holder.query('BEGIN');
    await holder.query('SELECT 1 FROM objections WHERE id = $1 FOR UPDATE', [id]);
    const pending = Array.from({ length: 10 }, (_, i) =>
      h.api('POST', `/admin/objections/${id}/ruling`, {
        token: h.tokenFor(`reviewer-${i}`, 'reviewer'),
        body: { decision: i % 2 === 0 ? 'UPHOLD' : 'REJECT', note: `ruling number ${i}` },
      }),
    );
    await sleep(400);
    await holder.query('COMMIT');
    holder.release();
    const results = await Promise.all(pending);
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    const winner = results.find((r) => r.status === 201);
    const row = (await h.pool.query('SELECT status FROM objections')).rows[0];
    expect(row.status).toBe(winner?.json.status);
    const upheld = await h.events('ObjectionUpheld');
    const rejected = await h.events('ObjectionRejected');
    expect(upheld.length + rejected.length).toBe(1);
    expect(results.every((r) => [200, 201, 409].includes(r.status))).toBe(true);
    expect((await h.api('GET', '/admin/audit/objections', { token: h.adminToken() })).json.ok).toBe(true);
  });

  it('keeps candidates from ruling and checks the linked key version', async () => {
    await publishKey();
    const { id, token } = await paidObjection();
    const body = { decision: 'UPHOLD', note: 'key fixed in revision two', keyVersion: 2 };
    expect((await h.api('POST', `/admin/objections/${id}/ruling`, { token, body })).status).toBe(403);

    const missing = await h.api('POST', `/admin/objections/${id}/ruling`, { token: reviewer(), body });
    expect(missing.status).toBe(422);
    expect(missing.json.code).toBe('bad_key_version');

    const rejectWithKey = await h.api('POST', `/admin/objections/${id}/ruling`, {
      token: reviewer(),
      body: { decision: 'REJECT', note: 'no change', keyVersion: 1 },
    });
    expect(rejectWithKey.status).toBe(422);

    const revision = await h.api('POST', '/admin/keys/revisions', {
      token: h.adminToken(),
      body: { reason: 'objection on question 3 accepted', changes: [{ shift: 1, question: 3, answer: 'B' }] },
    });
    expect(revision.status).toBe(201);
    const ok = await h.api('POST', `/admin/objections/${id}/ruling`, { token: reviewer(), body });
    expect(ok.status).toBe(201);
    expect(ok.json.keyVersion).toBe(2);
    expect((await h.events('ObjectionUpheld'))[0]?.payload).toMatchObject({ keyVersion: 2 });
  });

  it('answers 404 for an objection that does not exist', async () => {
    const res = await h.api('POST', `/admin/objections/${randomUUID()}/ruling`, {
      token: reviewer(),
      body: { decision: 'REJECT', note: 'nothing there' },
    });
    expect(res.status).toBe(404);
  });
});

describe('scenario 9: the database and the audit', () => {
  it('refuses states the service must never produce', async () => {
    await publishKey();
    const { id, applicantId, token } = await paidObjection();
    const run = (sql: string, params: unknown[] = []) => h.pool.query(sql, params);

    await expect(run(`UPDATE objections SET status = 'UPHELD' WHERE id = $1`, [id])).rejects.toMatchObject({ code: '23514' });
    await expect(run(`UPDATE objections SET key_version = 1 WHERE id = $1`, [id])).rejects.toMatchObject({ code: '23514' });
    await expect(run(`UPDATE objections SET status = 'PAID', fee_payment_id = NULL WHERE id = $1`, [id])).rejects.toMatchObject({ code: '23514' });
    await expect(run(`UPDATE objections SET claimed_answer = 'E' WHERE id = $1`, [id])).rejects.toMatchObject({ code: '23514' });
    await expect(
      run(
        `INSERT INTO objections (applicant_id, roll_no, shift, question_no, reason) VALUES ($1, $2, 1, 3, 'again')`,
        [applicantId, rollOf(1)],
      ),
    ).rejects.toMatchObject({ code: '23505' });
    expect((await raise(token)).status).toBe(200);
  });

  it('is clean after a normal run and notices a ruling whose event is missing or doubled', async () => {
    await publishKey();
    const { id } = await paidObjection();
    await h.api('POST', `/admin/objections/${id}/ruling`, {
      token: reviewer(),
      body: { decision: 'UPHOLD', note: 'right answer is B' },
    });
    const audit = () => h.api('GET', '/admin/audit/objections', { token: h.adminToken() });
    expect((await audit()).json).toMatchObject({ ok: true, paidAwaitingRuling: 0 });

    await h.pool.query(`INSERT INTO outbox (event_id, type, version, aggregate_id, trace_id, occurred_at, payload)
      SELECT gen_random_uuid(), type, version, aggregate_id, trace_id, occurred_at, payload FROM outbox WHERE type = 'ObjectionUpheld'`);
    expect((await audit()).json.objectionsWithMoreThanOneRulingEvent).toEqual([id]);

    await h.pool.query(`DELETE FROM outbox WHERE type = 'ObjectionUpheld'`);
    const missing = (await audit()).json;
    expect(missing.ok).toBe(false);
    expect(missing.rulingsWithoutMatchingEvent).toEqual([id]);
  });
});

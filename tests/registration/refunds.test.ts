import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildEnvelope } from '../../src/common/events.js';
import { startHarness, type Harness } from '../helpers/harness.js';

let h: Harness;

beforeAll(async () => {
  h = await startHarness();
});

afterAll(async () => {
  await h.close();
});

beforeEach(async () => {
  await h.resetState();
});

function scoringEvent(type: string, objectionId: string, applicantId: string) {
  return buildEnvelope(
    'scoring',
    { type, aggregateId: objectionId, payload: { objectionId, applicantId, rollNo: 'PH260000001', shift: 1, questionNo: 3 } },
    new Date(),
  );
}

async function raised(): Promise<{ applicantId: string; token: string; objectionId: string }> {
  const { applicantId, token } = await h.register();
  const objectionId = randomUUID();
  await h.refunds.handleScoringEvent(scoringEvent('ObjectionRaised', objectionId, applicantId));
  return { applicantId, token, objectionId };
}

async function paid(): Promise<{ applicantId: string; token: string; objectionId: string; paymentId: string }> {
  const base = await raised();
  const start = await h.api('POST', `/objections/${base.objectionId}/fee-payment`, { token: base.token });
  expect(start.status).toBe(202);
  await h.gw('POST', `/control/pay/${start.json.paymentId}`, { outcome: 'SUCCEEDED' });
  const view = await h.api('GET', `/objections/${base.objectionId}/fee-payment`, { token: base.token });
  expect(view.json.status).toBe('SUCCEEDED');
  return { ...base, paymentId: start.json.paymentId };
}

async function refundCount(): Promise<number> {
  return (await h.pool.query('SELECT count(*)::int AS n FROM refunds')).rows[0].n;
}

describe('scenario 9: the objection fee', () => {
  it('lets only the applicant who raised the objection pay its fee, and charges once', async () => {
    const mine = await raised();
    const other = await h.register();

    expect((await h.api('POST', `/objections/${mine.objectionId}/fee-payment`, { token: other.token })).status).toBe(404);
    expect((await h.api('POST', `/objections/${randomUUID()}/fee-payment`, { token: mine.token })).status).toBe(404);

    const first = await h.api('POST', `/objections/${mine.objectionId}/fee-payment`, { token: mine.token });
    const second = await h.api('POST', `/objections/${mine.objectionId}/fee-payment`, { token: mine.token });
    expect(second.json.paymentId).toBe(first.json.paymentId);
    expect(first.json.amountPaise).toBe(h.config.objectionFeePaise);

    await h.gw('POST', `/control/pay/${first.json.paymentId}`, { outcome: 'SUCCEEDED' });
    const third = await h.api('POST', `/objections/${mine.objectionId}/fee-payment`, { token: mine.token });
    expect(third.status).toBe(200);
    expect(third.json).toMatchObject({ paymentId: first.json.paymentId, status: 'SUCCEEDED' });

    expect((await h.gw('GET', '/control/ledger')).json.charges[mine.applicantId]).toBe(1);
    expect(await h.events('ObjectionFeePaid', mine.objectionId)).toHaveLength(1);
  });

  it('refuses a new fee payment for an objection that is already decided', async () => {
    const { applicantId, token, objectionId } = await raised();
    await h.refunds.handleScoringEvent(scoringEvent('ObjectionRejected', objectionId, applicantId));
    const res = await h.api('POST', `/objections/${objectionId}/fee-payment`, { token });
    expect(res.status).toBe(409);
    expect(res.json.code).toBe('objection_closed');
    expect((await h.gw('GET', '/control/ledger')).json.total).toBe(0);
  });
});

describe('scenario 9: refund once', () => {
  it('refunds an upheld objection once however many times the ruling arrives', async () => {
    const { applicantId, objectionId, paymentId } = await paid();
    const same = scoringEvent('ObjectionUpheld', objectionId, applicantId);

    await h.refunds.handleScoringEvent(same);
    await h.refunds.handleScoringEvent(same);
    await Promise.all([
      ...Array.from({ length: 5 }, () => h.refunds.handleScoringEvent(same)),
      ...Array.from({ length: 4 }, () =>
        h.refunds.handleScoringEvent(scoringEvent('ObjectionUpheld', objectionId, applicantId)).catch(() => false),
      ),
    ]);
    expect(await refundCount()).toBe(1);

    expect(await h.refunds.sweepOnce()).toBe(1);
    expect(await h.refunds.sweepOnce()).toBe(0);

    const ledger = (await h.gw('GET', '/control/ledger')).json;
    expect(ledger.refunds[paymentId]).toBe(1);
    expect(ledger.refundedPaise[paymentId]).toBe(h.config.objectionFeePaise);
    const row = (await h.pool.query('SELECT status, amount_paise FROM refunds')).rows[0];
    expect(row).toMatchObject({ status: 'SUCCEEDED', amount_paise: h.config.objectionFeePaise });
    expect(await h.events('RefundIssued', objectionId)).toHaveLength(1);
    expect((await h.api('GET', '/admin/audit/refunds', { token: h.tokenFor('a', 'admin') })).json.ok).toBe(true);
    const mine = await h.api('GET', `/applicants/${applicantId}/refunds`, { token: h.tokenFor(applicantId, 'candidate') });
    expect(mine.json).toHaveLength(1);
    expect(mine.json[0].status).toBe('SUCCEEDED');
  });

  it('does not refund twice when the gateway applied the refund but the answer was lost', async () => {
    const { applicantId, objectionId, paymentId } = await paid();
    await h.refunds.handleScoringEvent(scoringEvent('ObjectionUpheld', objectionId, applicantId));

    await h.gw('POST', '/control/faults', { holdRefundMs: 800 });
    await h.refunds.sweepOnce();
    let row = (await h.pool.query('SELECT status, attempts, last_error FROM refunds')).rows[0];
    expect(row.status).toBe('PENDING');
    expect(row.attempts).toBe(1);
    expect(row.last_error).toBeTruthy();
    expect((await h.gw('GET', '/control/ledger')).json.refunds[paymentId]).toBe(1);

    await h.gw('POST', '/control/faults', { holdRefundMs: 0 });
    await h.refunds.sweepOnce();
    row = (await h.pool.query('SELECT status FROM refunds')).rows[0];
    expect(row.status).toBe('SUCCEEDED');
    const ledger = (await h.gw('GET', '/control/ledger')).json;
    expect(ledger.refunds[paymentId]).toBe(1);
    expect(ledger.refundTotal).toBe(1);
    expect(await h.events('RefundIssued', objectionId)).toHaveLength(1);
  });

  it('makes one refund and one event when many sweepers run at the same time', async () => {
    const { applicantId, objectionId, paymentId } = await paid();
    await h.refunds.handleScoringEvent(scoringEvent('ObjectionUpheld', objectionId, applicantId));
    await Promise.all(Array.from({ length: 8 }, () => h.refunds.sweepOnce()));
    await h.refunds.sweepOnce();
    expect((await h.gw('GET', '/control/ledger')).json.refunds[paymentId]).toBe(1);
    expect(await h.events('RefundIssued', objectionId)).toHaveLength(1);
    expect((await h.pool.query('SELECT status FROM refunds')).rows[0].status).toBe('SUCCEEDED');
  });

  it('keeps checking a refund the gateway holds as pending until it settles', async () => {
    const { applicantId, objectionId, paymentId } = await paid();
    await h.refunds.handleScoringEvent(scoringEvent('ObjectionUpheld', objectionId, applicantId));
    await h.gw('POST', '/control/faults', { refundMode: 'pending' });

    await h.refunds.sweepOnce();
    await h.refunds.sweepOnce();
    let row = (await h.pool.query('SELECT status, gateway_ref FROM refunds')).rows[0];
    expect(row.status).toBe('PENDING');
    expect(row.gateway_ref).toMatch(/^rf_/);
    expect(await h.events('RefundIssued', objectionId)).toHaveLength(0);

    await h.gw('POST', '/control/settle-refunds');
    await h.refunds.sweepOnce();
    row = (await h.pool.query('SELECT status FROM refunds')).rows[0];
    expect(row.status).toBe('SUCCEEDED');
    expect(await h.events('RefundIssued', objectionId)).toHaveLength(1);
    expect((await h.gw('GET', '/control/ledger')).json.refunds[paymentId]).toBe(1);
  });

  it('gives no refund for a rejected objection and refuses a ruling that contradicts it', async () => {
    const { applicantId, objectionId } = await paid();
    await h.refunds.handleScoringEvent(scoringEvent('ObjectionRejected', objectionId, applicantId));
    await expect(
      h.refunds.handleScoringEvent(scoringEvent('ObjectionUpheld', objectionId, applicantId)),
    ).rejects.toThrow();
    expect(await refundCount()).toBe(0);
    expect(await h.refunds.sweepOnce()).toBe(0);
    expect((await h.pool.query('SELECT status FROM objections')).rows[0].status).toBe('REJECTED');
    expect((await h.gw('GET', '/control/ledger')).json.refundTotal).toBe(0);
  });

  it('marks a refund the gateway refuses as failed and raises an alert event instead of retrying forever', async () => {
    const { applicantId, objectionId } = await paid();
    await h.refunds.handleScoringEvent(scoringEvent('ObjectionUpheld', objectionId, applicantId));
    await h.gw('POST', '/control/faults', { refundMode: 'reject' });
    await h.refunds.sweepOnce();
    expect((await h.pool.query('SELECT status FROM refunds')).rows[0].status).toBe('FAILED');
    expect(await h.events('RefundFailed', objectionId)).toHaveLength(1);
    expect(await h.events('RefundIssued', objectionId)).toHaveLength(0);
    expect(await h.refunds.sweepOnce()).toBe(0);
    const failed = await h.api('GET', '/admin/refunds?status=FAILED', { token: h.tokenFor('a', 'ops') });
    expect(failed.json).toHaveLength(1);
  });

  it('waits for the fee and retries the same ruling when it arrives before the payment is recorded', async () => {
    const { applicantId, token, objectionId } = await raised();
    const ruling = scoringEvent('ObjectionUpheld', objectionId, applicantId);
    await expect(h.refunds.handleScoringEvent(ruling)).rejects.toThrow();
    expect((await h.pool.query(`SELECT count(*)::int AS n FROM inbox WHERE event_id = $1`, [ruling.eventId])).rows[0].n).toBe(0);
    expect((await h.pool.query('SELECT status FROM objections')).rows[0].status).toBe('RAISED');

    const start = await h.api('POST', `/objections/${objectionId}/fee-payment`, { token });
    await h.gw('POST', `/control/pay/${start.json.paymentId}`, { outcome: 'SUCCEEDED' });
    expect(await h.refunds.handleScoringEvent(ruling)).toBe(true);
    await h.refunds.sweepOnce();
    expect((await h.pool.query('SELECT status FROM refunds')).rows[0].status).toBe('SUCCEEDED');
  });

  it('is the database that refuses a second refund for the same objection or the same payment', async () => {
    const first = await paid();
    await h.refunds.handleScoringEvent(scoringEvent('ObjectionUpheld', first.objectionId, first.applicantId));
    const row = (await h.pool.query('SELECT * FROM refunds')).rows[0];

    const insert = (objectionId: string, paymentId: string) =>
      h.pool.query(
        `INSERT INTO refunds (id, objection_id, payment_id, applicant_id, amount_paise) VALUES ($1, $2, $3, $4, $5)`,
        [randomUUID(), objectionId, paymentId, row.applicant_id, row.amount_paise],
      );
    await expect(insert(row.objection_id, row.payment_id)).rejects.toMatchObject({ code: '23505' });
    await expect(insert(randomUUID(), row.payment_id)).rejects.toMatchObject({ code: '23505' });
    expect(await refundCount()).toBe(1);
  });

  it('asks the gateway for exactly the fee that was paid, and the gateway itself refuses a second refund for it', async () => {
    const { applicantId, objectionId, paymentId } = await paid();
    await h.refunds.handleScoringEvent(scoringEvent('ObjectionUpheld', objectionId, applicantId));
    await h.refunds.sweepOnce();
    const again = await h.gw('POST', '/refunds', {
      idempotencyKey: `refund:${randomUUID()}`,
      reference: randomUUID(),
      paymentReference: paymentId,
      amountPaise: h.config.objectionFeePaise,
    });
    expect(again.status).toBe(422);
    expect((await h.gw('GET', '/control/ledger')).json.refunds[paymentId]).toBe(1);
  });

  it('shows a tampered refund in the audit', async () => {
    const { applicantId, objectionId } = await paid();
    await h.refunds.handleScoringEvent(scoringEvent('ObjectionUpheld', objectionId, applicantId));
    await h.refunds.sweepOnce();
    const audit = () => h.api('GET', '/admin/audit/refunds', { token: h.tokenFor('a', 'admin') });
    expect((await audit()).json.ok).toBe(true);

    await h.pool.query('UPDATE refunds SET amount_paise = amount_paise + 1');
    expect((await audit()).json.refundAmountNotEqualToFee).toEqual([objectionId]);
    await h.pool.query('UPDATE refunds SET amount_paise = amount_paise - 1');

    await h.pool.query(`UPDATE objections SET status = 'REJECTED'`);
    expect((await audit()).json.refundsForObjectionsNotUpheld).toEqual([objectionId]);
    await h.pool.query(`UPDATE objections SET status = 'UPHELD'`);

    await h.pool.query(`DELETE FROM outbox WHERE type = 'RefundIssued'`);
    expect((await audit()).json.refundsWithoutIssuedEvent).toEqual([objectionId]);
  });

  it('flags an upheld objection with a paid fee that has no refund', async () => {
    const { applicantId, objectionId } = await paid();
    await h.refunds.handleScoringEvent(scoringEvent('ObjectionUpheld', objectionId, applicantId));
    await h.pool.query('DELETE FROM refunds');
    const audit = await h.api('GET', '/admin/audit/refunds', { token: h.tokenFor('a', 'admin') });
    expect(audit.json.ok).toBe(false);
    expect(audit.json.upheldWithPaidFeeButNoRefund).toEqual([objectionId]);
  });

  it('keeps other roles away from the refund list', async () => {
    const { token } = await h.register();
    expect((await h.api('GET', '/admin/refunds', { token })).status).toBe(403);
    expect((await h.api('GET', '/admin/audit/refunds', { token })).status).toBe(403);
    expect((await h.api('GET', '/admin/refunds')).status).toBe(401);
  });
});

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sleep } from '../../src/common/util.js';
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

async function paymentRows(applicantId: string) {
  const res = await h.pool.query(
    `SELECT id, status FROM payments WHERE applicant_id = $1 ORDER BY created_at`,
    [applicantId],
  );
  return res.rows as { id: string; status: string }[];
}

async function admin() {
  return h.tokenFor('00000000-0000-0000-0000-000000000001', 'admin');
}

describe('scenario 1: fee payment with timeouts and duplicate callbacks', () => {
  it('charges once when the gateway times out, the callback comes twice and once more an hour later', async () => {
    const { applicantId, token } = await h.register();
    await h.gw('POST', '/control/faults', { holdCreateMs: 900, callbackCopies: 2, lateCallbackCopies: 1 });

    const first = await h.api('POST', `/applicants/${applicantId}/fee-payment`, { token });
    expect(first.status).toBe(202);
    expect(first.json.status).toBe('PENDING');
    expect(first.json.gatewayRef).toBeNull();

    await h.gw('POST', '/control/faults', { holdCreateMs: 0 });
    const retry = await h.api('POST', `/applicants/${applicantId}/fee-payment`, { token });
    expect(retry.json.paymentId).toBe(first.json.paymentId);
    expect(retry.json.gatewayRef).not.toBeNull();

    await sleep(1000);
    expect((await h.gw('GET', '/control/ledger')).json.total).toBe(1);

    const paid = await h.gw('POST', `/control/pay/${first.json.paymentId}`, { outcome: 'SUCCEEDED' });
    expect(paid.json.delivered).toEqual([200, 200]);

    const status = await h.api('GET', `/applicants/${applicantId}/fee-payment`, { token });
    expect(status.json.status).toBe('SUCCEEDED');

    await h.advanceClock(60 * 60 * 1000);
    const late = await h.gw('POST', '/control/flush-late');
    expect(late.json.delivered).toEqual([200]);

    expect(await paymentRows(applicantId)).toHaveLength(1);
    expect(await h.events('FeePaid', applicantId)).toHaveLength(1);
    expect(await h.events('ApplicationCompleted', applicantId)).toHaveLength(1);
    const ledger = await h.gw('GET', '/control/ledger');
    expect(ledger.json.charges[applicantId]).toBe(1);
    const audit = await h.api('GET', '/admin/audit/fees', { token: await admin() });
    expect(audit.json.ok).toBe(true);
    const applicant = await h.api('GET', `/applicants/${applicantId}`, { token });
    expect(applicant.json.status).toBe('COMPLETE');
  });

  it('creates one payment and one gateway charge when the candidate taps pay ten times at once', async () => {
    const { applicantId, token } = await h.register();
    const results = await Promise.all(
      Array.from({ length: 10 }, () => h.api('POST', `/applicants/${applicantId}/fee-payment`, { token })),
    );
    const ids = new Set(results.map((r) => r.json.paymentId));
    expect(ids.size).toBe(1);
    expect(results.every((r) => r.status === 202)).toBe(true);
    expect(await paymentRows(applicantId)).toHaveLength(1);
    expect((await h.gw('GET', '/control/ledger')).json.total).toBe(1);
  });

  it('applies ten simultaneous identical callbacks once', async () => {
    const { applicantId, token } = await h.register();
    const started = await h.api('POST', `/applicants/${applicantId}/fee-payment`, { token });
    await h.gw('POST', '/control/faults', { dropCallbacks: true });
    await h.gw('POST', `/control/pay/${started.json.paymentId}`, { outcome: 'SUCCEEDED' });
    const body = {
      eventId: 'evt-dup-1',
      reference: started.json.paymentId,
      gatewayRef: started.json.gatewayRef,
      status: 'SUCCEEDED',
      amountPaise: 50000,
    };
    const results = await Promise.all(Array.from({ length: 10 }, () => h.signedCallback(body)));
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(await h.events('FeePaid', applicantId)).toHaveLength(1);
    const rows = await paymentRows(applicantId);
    expect(rows.map((r) => r.status)).toEqual(['SUCCEEDED']);
    const stored = await h.pool.query(`SELECT count(*)::int AS n FROM gateway_events`);
    expect(stored.rows[0].n).toBe(1);
  });

  it('marks a payment disputed when the callback says success but the status query says failed', async () => {
    const { applicantId, token } = await h.register();
    const started = await h.api('POST', `/applicants/${applicantId}/fee-payment`, { token });
    await h.gw('POST', '/control/faults', { queryMode: 'failed' });
    await h.gw('POST', `/control/pay/${started.json.paymentId}`, { outcome: 'SUCCEEDED' });

    const status = await h.api('GET', `/applicants/${applicantId}/fee-payment`, { token });
    expect(status.json.status).toBe('DISPUTED');
    expect(await h.events('FeePaid', applicantId)).toHaveLength(0);
    expect(await h.events('PaymentDisputed', applicantId)).toHaveLength(1);
    const applicant = await h.api('GET', `/applicants/${applicantId}`, { token });
    expect(applicant.json.status).toBe('REGISTERED');

    const again = await h.api('POST', `/applicants/${applicantId}/fee-payment`, { token });
    expect(again.json.paymentId).toBe(started.json.paymentId);
    expect(again.json.status).toBe('DISPUTED');
    expect(await paymentRows(applicantId)).toHaveLength(1);

    const resolved = await h.api('POST', `/admin/payments/${started.json.paymentId}/resolve-dispute`, {
      token: await admin(),
      body: { outcome: 'SUCCEEDED' },
    });
    expect(resolved.json.changed).toBe(true);
    expect(await h.events('FeePaid', applicantId)).toHaveLength(1);
  });

  it('allows a new attempt after a failure and charges once overall', async () => {
    const { applicantId, token } = await h.register();
    const first = await h.api('POST', `/applicants/${applicantId}/fee-payment`, { token });
    await h.gw('POST', `/control/pay/${first.json.paymentId}`, { outcome: 'FAILED' });
    expect((await h.api('GET', `/applicants/${applicantId}/fee-payment`, { token })).json.status).toBe('FAILED');

    const second = await h.api('POST', `/applicants/${applicantId}/fee-payment`, { token });
    expect(second.json.paymentId).not.toBe(first.json.paymentId);
    expect(second.json.status).toBe('PENDING');
    await h.gw('POST', `/control/pay/${second.json.paymentId}`, { outcome: 'SUCCEEDED' });

    const rows = await paymentRows(applicantId);
    expect(rows.map((r) => r.status)).toEqual(['FAILED', 'SUCCEEDED']);
    expect(await h.events('FeePaid', applicantId)).toHaveLength(1);
    expect((await h.gw('GET', '/control/ledger')).json.charges[applicantId]).toBe(1);
  });

  it('turns a late success on a failed payment into a dispute instead of a second fee', async () => {
    const { applicantId, token } = await h.register();
    const first = await h.api('POST', `/applicants/${applicantId}/fee-payment`, { token });
    await h.gw('POST', `/control/pay/${first.json.paymentId}`, { outcome: 'FAILED' });
    await h.gw('POST', `/control/pay/${first.json.paymentId}`, { outcome: 'SUCCEEDED' });
    const rows = await paymentRows(applicantId);
    expect(rows.map((r) => r.status)).toEqual(['DISPUTED']);
    expect(await h.events('FeePaid', applicantId)).toHaveLength(0);
  });

  it('resolves a silently paid payment through the sweeper when no callback ever arrives', async () => {
    const { applicantId, token } = await h.register();
    const started = await h.api('POST', `/applicants/${applicantId}/fee-payment`, { token });
    await h.gw('POST', '/control/faults', { dropCallbacks: true });
    await h.gw('POST', `/control/pay/${started.json.paymentId}`, { outcome: 'SUCCEEDED' });
    expect((await paymentRows(applicantId))[0]?.status).toBe('PENDING');

    await h.payments.sweepOnce();
    expect((await paymentRows(applicantId))[0]?.status).toBe('SUCCEEDED');
    expect(await h.events('FeePaid', applicantId)).toHaveLength(1);
  });

  it('only fails a payment the gateway has never heard of after the grace period', async () => {
    const { applicantId, token } = await h.register();
    await h.api('POST', `/applicants/${applicantId}/fee-payment`, { token });
    await h.gw('POST', '/control/reset');

    await h.payments.sweepOnce();
    expect((await paymentRows(applicantId))[0]?.status).toBe('PENDING');

    h.advanceClock(h.config.notFoundGraceMs + 1000);
    await h.payments.sweepOnce();
    expect((await paymentRows(applicantId))[0]?.status).toBe('FAILED');
  });

  it('leaves a payment pending while the gateway status query is unavailable', async () => {
    const { applicantId, token } = await h.register();
    const started = await h.api('POST', `/applicants/${applicantId}/fee-payment`, { token });
    await h.gw('POST', '/control/pay/' + started.json.paymentId, { outcome: 'SUCCEEDED' });
    await h.pool.query(`UPDATE payments SET status = 'PENDING' WHERE id = $1`, [started.json.paymentId]);
    await h.gw('POST', '/control/faults', { queryMode: 'unavailable' });
    await h.payments.sweepOnce();
    expect((await paymentRows(applicantId))[0]?.status).toBe('PENDING');
    await h.gw('POST', '/control/faults', { queryMode: 'truth' });
    await h.payments.sweepOnce();
    expect((await paymentRows(applicantId))[0]?.status).toBe('SUCCEEDED');
  });
});

describe('waivers', () => {
  it('completes a waived applicant without any payment', async () => {
    const { applicantId, token } = await h.register({ waiverEligible: true });
    const applicant = await h.api('GET', `/applicants/${applicantId}`, { token });
    expect(applicant.json.status).toBe('COMPLETE');
    expect(await h.events('FeeWaived', applicantId)).toHaveLength(1);
    expect(await h.events('ApplicationCompleted', applicantId)).toHaveLength(1);
    const pay = await h.api('POST', `/applicants/${applicantId}/fee-payment`, { token });
    expect(pay.json.status).toBe('WAIVED');
    expect(await paymentRows(applicantId)).toHaveLength(0);
    const audit = await h.api('GET', '/admin/audit/fees', { token: await admin() });
    expect(audit.json.ok).toBe(true);
  });
});

describe('invariant 10: access control and callback authenticity', () => {
  it('keeps one candidate out of another candidate data and admin endpoints', async () => {
    const a = await h.register();
    const b = await h.register({ fullName: 'Other Candidate' });

    const noToken = await h.api('GET', `/applicants/${a.applicantId}`);
    expect(noToken.status).toBe(401);
    const crossRead = await h.api('GET', `/applicants/${a.applicantId}`, { token: b.token });
    expect(crossRead.status).toBe(403);
    const crossPay = await h.api('POST', `/applicants/${a.applicantId}/fee-payment`, { token: b.token });
    expect(crossPay.status).toBe(403);
    const audit = await h.api('GET', '/admin/audit/fees', { token: a.token });
    expect(audit.status).toBe(403);
    const adminRead = await h.api('GET', `/applicants/${a.applicantId}`, { token: await admin() });
    expect(adminRead.status).toBe(200);
    const adminPay = await h.api('POST', `/applicants/${a.applicantId}/fee-payment`, { token: await admin() });
    expect(adminPay.status).toBe(403);
    expect(await paymentRows(a.applicantId)).toHaveLength(0);
  });

  it('rejects callbacks without a valid signature', async () => {
    const { applicantId, token } = await h.register();
    const started = await h.api('POST', `/applicants/${applicantId}/fee-payment`, { token });
    await h.gw('POST', '/control/faults', { dropCallbacks: true });
    await h.gw('POST', `/control/pay/${started.json.paymentId}`, { outcome: 'SUCCEEDED' });
    const body = JSON.stringify({
      eventId: 'evt-forged',
      reference: started.json.paymentId,
      gatewayRef: 'gw_forged',
      status: 'SUCCEEDED',
      amountPaise: 50000,
    });
    const forged = await fetch(`${h.regUrl}/gateway/callback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-gateway-signature': 'deadbeef' },
      body,
    });
    expect(forged.status).toBe(401);
    const unsigned = await fetch(`${h.regUrl}/gateway/callback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });
    expect(unsigned.status).toBe(401);
    expect((await paymentRows(applicantId))[0]?.status).toBe('PENDING');
  });
});

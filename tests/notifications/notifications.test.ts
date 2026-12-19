import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sleep } from '../../src/common/util.js';
import { startNotificationsHarness, type NotificationsHarness } from '../helpers/notificationsHarness.js';

let h: NotificationsHarness;

beforeAll(async () => {
  h = await startNotificationsHarness();
});

afterAll(async () => {
  await h.close();
});

beforeEach(async () => {
  await h.resetState();
});

async function setup(opts: { phone?: string | null } = {}) {
  const applicantId = await h.applicant(opts);
  await h.card(applicantId);
  const rows = await h.rows(applicantId);
  return { applicantId, row: rows[0] };
}

describe('sms first, delivery receipts', () => {
  it('sends an admit card sms once with the row id as the client reference', async () => {
    const { applicantId, row } = await setup();
    expect(row.status).toBe('PENDING');
    await h.drain();
    const after = (await h.rows(applicantId))[0];
    expect(after.status).toBe('SENT');
    expect(after.vendor_ref).toMatch(/^fake-/);
    expect(h.vendor.calls).toHaveLength(1);
    expect(h.vendor.calls[0]).toMatchObject({ channel: 'SMS', clientRef: row.id, to: '9876500000' });
    expect(h.vendor.calls[0]?.text).toContain('admit card');
  });

  it('marks delivered on a receipt and ignores the same receipt arriving twice', async () => {
    const { applicantId, row } = await setup();
    await h.drain();
    expect((await h.receipt('sms', row.id, 'DELIVERED')).status).toBe(200);
    expect((await h.receipt('sms', row.id, 'DELIVERED')).status).toBe(200);
    const after = (await h.rows(applicantId))[0];
    expect(after.status).toBe('DELIVERED');
    expect(after.delivered_at).not.toBeNull();
    expect(h.vendor.calls).toHaveLength(1);
  });

  it('accepts a receipt that arrives before our own send call returns', async () => {
    const { applicantId, row } = await setup();
    h.vendor.behave = async (call) => {
      await h.receipt('sms', call.clientRef, 'DELIVERED', { messageId: 'early-1' });
      return { kind: 'accepted', messageId: 'early-1' };
    };
    await h.drain();
    const after = (await h.rows(applicantId))[0];
    expect(after.id).toBe(row.id);
    expect(after.status).toBe('DELIVERED');
    expect(after.vendor_ref).toBe('early-1');
  });

  it('rejects a receipt with a bad signature and ignores unknown references', async () => {
    const { row } = await setup();
    await h.drain();
    expect((await h.receipt('sms', row.id, 'DELIVERED', { signWith: 'wrong-secret' })).status).toBe(401);
    expect((await h.row(row.id)).status).toBe('SENT');
    const unknown = await h.receipt('sms', '11111111-1111-4111-8111-111111111111', 'DELIVERED');
    expect(unknown.status).toBe(200);
    expect(unknown.json.ignored).toBe(true);
  });

  it('skips people without a phone number and never calls the vendor for them', async () => {
    const { applicantId, row } = await setup({ phone: null });
    expect(row.status).toBe('SKIPPED');
    await h.drain();
    expect(h.vendor.calls).toHaveLength(0);
    expect((await h.rows(applicantId))[0].status).toBe('SKIPPED');
  });

  it('sends a refund notice and does not duplicate it when the event repeats', async () => {
    const applicantId = await h.applicant();
    const objectionId = '0b1c2d3e-0000-4000-8000-000000000001';
    await h.refund(applicantId, objectionId);
    await h.refund(applicantId, objectionId);
    await h.drain();
    const rows = await h.rows(applicantId);
    expect(rows).toHaveLength(1);
    expect(rows[0].kind).toBe('REFUND');
    expect(h.vendor.calls[0]?.text).toContain('250.00');
  });

  it('waits for the contact when the card event shows up before the application event', async () => {
    const applicantId = '22222222-2222-4222-8222-222222222222';
    await expect(h.card(applicantId)).rejects.toThrow(/not known yet/);
    expect(await h.rows(applicantId)).toHaveLength(0);
  });
});

describe('vendor limits and failures', () => {
  it('backs off on 429 without burning attempts and never sends one message twice', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const applicantId = await h.applicant();
      await h.card(applicantId);
      ids.push(applicantId);
    }
    let limited = 0;
    const acceptedRefs: string[] = [];
    h.vendor.behave = (call) => {
      if (call.n % 2 === 0 && limited < 4) {
        limited += 1;
        return { kind: 'rate_limited', retryAfterMs: 20 };
      }
      acceptedRefs.push(call.clientRef);
      return { kind: 'accepted', messageId: null };
    };
    await h.drain({ maxMs: 8000 });
    const all = await h.pool.query(`SELECT status, attempts FROM notifications`);
    expect(limited).toBe(4);
    expect(all.rows.every((r) => r.status === 'SENT')).toBe(true);
    expect(all.rows.every((r) => r.attempts === 1)).toBe(true);
    expect(new Set(acceptedRefs).size).toBe(acceptedRefs.length);
    expect(acceptedRefs).toHaveLength(6);
  });

  it('retries a server error and then succeeds', async () => {
    const { applicantId } = await setup();
    h.vendor.behave = (call) => (call.n < 3 ? { kind: 'retry', reason: 'vendor answered 503' } : { kind: 'accepted', messageId: null });
    await h.drain();
    const row = (await h.rows(applicantId))[0];
    expect(row.status).toBe('SENT');
    expect(row.attempts).toBe(3);
  });

  it('does not send twice when the vendor accepted but the answer was lost', async () => {
    const { applicantId, row } = await setup();
    let first = true;
    h.vendor.behave = async (call) => {
      if (first) {
        first = false;
        h.vendor.accepted.set(`${call.channel}:${call.clientRef}`, 'lost-answer-1');
        return { kind: 'retry', reason: 'timeout' };
      }
      return { kind: 'accepted', messageId: null };
    };
    await h.drain();
    const after = (await h.rows(applicantId))[0];
    expect(after.id).toBe(row.id);
    expect(after.status).toBe('SENT');
    expect(after.vendor_ref).toBe('lost-answer-1');
    expect(h.vendor.calls).toHaveLength(1);
    expect(h.vendor.lookups).toHaveLength(1);
  });

  it('does not resend while the vendor cannot tell us whether an earlier try went through', async () => {
    const { applicantId } = await setup();
    let first = true;
    h.vendor.behave = (call) => {
      if (first) {
        first = false;
        h.vendor.accepted.set(`${call.channel}:${call.clientRef}`, 'maybe-1');
        return { kind: 'retry', reason: 'timeout' };
      }
      return { kind: 'accepted', messageId: null };
    };
    h.vendor.lookupDown = true;
    await h.service.sendDue();
    await sleep(10);
    await h.service.sendDue();
    expect(h.vendor.calls).toHaveLength(1);
    h.vendor.lookupDown = false;
    await sleep(30);
    await h.drain();
    expect((await h.rows(applicantId))[0].status).toBe('SENT');
    expect(h.vendor.calls).toHaveLength(1);
  });

  it('takes a claimed row back after the claim times out', async () => {
    const { applicantId, row } = await setup();
    await h.pool.query(
      `UPDATE notifications SET status = 'SENDING', attempts = 1, claimed_at = now() - interval '10 seconds' WHERE id = $1`,
      [row.id],
    );
    await h.drain();
    const after = (await h.rows(applicantId))[0];
    expect(after.status).toBe('SENT');
    expect(after.attempts).toBe(2);
  });
});

describe('sms then whatsapp', () => {
  it('falls back to whatsapp when the vendor rejects the sms', async () => {
    const { applicantId, row } = await setup();
    h.vendor.behave = (call) => (call.channel === 'SMS' ? { kind: 'rejected', reason: 'vendor answered 422' } : { kind: 'accepted', messageId: null });
    await h.drain();
    const rows = await h.rows(applicantId);
    expect(rows.map((r) => [r.channel, r.status])).toEqual([
      ['SMS', 'FAILED'],
      ['WHATSAPP', 'SENT'],
    ]);
    expect(rows[1].id).not.toBe(row.id);
    expect(h.vendor.calls.filter((c) => c.channel === 'WHATSAPP')).toHaveLength(1);
  });

  it('falls back after the tries run out', async () => {
    const { applicantId } = await setup();
    h.vendor.behave = (call) => (call.channel === 'SMS' ? { kind: 'retry', reason: 'vendor answered 503' } : { kind: 'accepted', messageId: null });
    await h.drain();
    const rows = await h.rows(applicantId);
    expect(rows[0]).toMatchObject({ channel: 'SMS', status: 'FAILED', attempts: 4 });
    expect(rows[1]).toMatchObject({ channel: 'WHATSAPP', status: 'SENT' });
  });

  it('falls back when the vendor reports a failed delivery', async () => {
    const { applicantId, row } = await setup();
    await h.drain();
    expect((await h.receipt('sms', row.id, 'FAILED')).json.applied).toBe(true);
    expect((await h.receipt('sms', row.id, 'FAILED')).json.applied).toBe(false);
    await h.drain();
    const rows = await h.rows(applicantId);
    expect(rows.map((r) => [r.channel, r.status])).toEqual([
      ['SMS', 'FAILED'],
      ['WHATSAPP', 'SENT'],
    ]);
  });

  it('falls back when an accepted sms never gets a receipt', async () => {
    const { applicantId } = await setup();
    await h.drain();
    await sleep(h.config.receiptTimeoutMs + 50);
    await h.drain();
    const rows = await h.rows(applicantId);
    expect(rows.map((r) => [r.channel, r.status])).toEqual([
      ['SMS', 'NO_RECEIPT'],
      ['WHATSAPP', 'SENT'],
    ]);
  });

  it('still records a late delivered receipt for the sms after the fallback went out', async () => {
    const { applicantId, row } = await setup();
    await h.drain();
    await sleep(h.config.receiptTimeoutMs + 50);
    await h.drain();
    await h.receipt('sms', row.id, 'DELIVERED');
    expect((await h.rows(applicantId))[0].status).toBe('DELIVERED');
  });

  it('gives up once, with an event, when both channels fail', async () => {
    const { applicantId } = await setup();
    h.vendor.behave = () => ({ kind: 'rejected', reason: 'vendor answered 422' });
    await h.drain();
    const rows = await h.rows(applicantId);
    expect(rows.map((r) => r.status)).toEqual(['FAILED', 'FAILED']);
    const gaveUp = await h.events('NotificationGaveUp');
    expect(gaveUp).toHaveLength(1);
    expect(gaveUp[0]?.payload.applicantId).toBe(applicantId);
    expect((await h.service.audit()).ok).toBe(true);
  });
});

describe('results fan out', () => {
  it('notifies everyone with a roll number once per revision', async () => {
    const a = await h.applicant();
    const b = await h.applicant();
    const c = await h.applicant({ phone: null });
    const d = await h.applicant();
    await h.card(a);
    await h.card(b);
    await h.card(c);
    await h.drain();
    h.vendor.reset();
    expect(await h.published(1)).toBe(true);
    await h.published(1);
    await h.drain();
    const results = await h.pool.query(`SELECT applicant_id, status FROM notifications WHERE kind = 'RESULT' ORDER BY applicant_id`);
    expect(results.rows).toHaveLength(3);
    expect(results.rows.filter((r) => r.status === 'SKIPPED')).toHaveLength(1);
    expect(results.rows.filter((r) => r.status === 'SENT')).toHaveLength(2);
    expect(results.rows.some((r) => r.applicant_id === d)).toBe(false);
    expect(h.vendor.calls).toHaveLength(2);
    await h.published(2);
    await h.drain();
    expect(h.vendor.calls).toHaveLength(4);
    expect(h.vendor.calls[2]?.text).toContain('revised');
  });
});

describe('push to departments', () => {
  let stub: Awaited<ReturnType<typeof import('../helpers/notificationsHarness.js').startDepartmentStub>>;

  beforeAll(async () => {
    const { startDepartmentStub } = await import('../helpers/notificationsHarness.js');
    stub = await startDepartmentStub(h.config.departmentSecret);
  });

  afterAll(async () => {
    await stub.close();
  });

  beforeEach(() => {
    stub.reset();
  });

  async function register(id: string) {
    const res = await h.api('PUT', `/admin/departments/${id}`, {
      token: h.adminToken(),
      body: { name: `Department ${id}`, webhookUrl: `${stub.url}/${id}` },
    });
    expect(res.status).toBe(200);
  }

  async function deliverAll(maxMs = 5000) {
    const deadline = Date.now() + maxMs;
    for (;;) {
      await h.service.deliverDue();
      const open = await h.pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM department_deliveries WHERE status IN ('PENDING', 'SENDING')`,
      );
      if ((open.rows[0]?.n ?? 0) === 0 || Date.now() > deadline) {
        return;
      }
      await sleep(5);
    }
  }

  it('pushes a published revision to every department with an idempotency key', async () => {
    await register('rrb');
    await register('ssc');
    await h.published(1);
    await deliverAll();
    expect(stub.received.map((r) => r.key).sort()).toEqual(['rrb:1', 'ssc:1']);
    const list = await h.api('GET', '/admin/departments/deliveries', { token: h.adminToken() });
    expect(list.json.deliveries.every((d: any) => d.status === 'DELIVERED')).toBe(true);
    expect((await h.service.audit()).ok).toBe(true);
  });

  it('never sends the old revision after the corrected one is out', async () => {
    await register('rrb');
    stub.mode = 'down';
    await h.published(1);
    await h.service.deliverDue();
    await sleep(20);
    await h.published(2);
    stub.mode = 'ok';
    await deliverAll();
    expect(stub.received.map((r) => r.revision)).toEqual([2]);
    const rows = await h.pool.query(`SELECT revision, status FROM department_deliveries ORDER BY revision`);
    expect(rows.rows).toEqual([
      { revision: 1, status: 'SUPERSEDED' },
      { revision: 2, status: 'DELIVERED' },
    ]);
    expect((await h.service.audit()).ok).toBe(true);
  });

  it('sends the notice for a corrected revision after the first one was delivered', async () => {
    await register('rrb');
    await h.published(1);
    await deliverAll();
    await h.published(2);
    await deliverAll();
    expect(stub.received.map((r) => r.revision)).toEqual([1, 2]);
    const rows = await h.pool.query(`SELECT revision, delivered_at FROM department_deliveries ORDER BY revision`);
    expect(rows.rows[0]?.delivered_at.getTime()).toBeLessThanOrEqual(rows.rows[1]?.delivered_at.getTime());
  });

  it('retries when the answer is lost without delivering twice', async () => {
    await register('rrb');
    stub.mode = 'lose_first';
    await h.published(1);
    await deliverAll();
    expect(stub.received).toHaveLength(1);
    expect(stub.requests.length).toBeGreaterThanOrEqual(2);
    const row = await h.pool.query(`SELECT status, attempts FROM department_deliveries`);
    expect(row.rows[0]).toMatchObject({ status: 'DELIVERED', attempts: 2 });
  });

  it('marks a refused notice failed, raises an event, and delivers after a manual retry', async () => {
    await register('rrb');
    stub.mode = 'reject';
    await h.published(1);
    await deliverAll();
    const failed = await h.pool.query(`SELECT status, attempts, last_error FROM department_deliveries`);
    expect(failed.rows[0]).toMatchObject({ status: 'FAILED', attempts: 1 });
    expect((await h.events('DepartmentNoticeFailed')).length).toBe(1);
    stub.mode = 'ok';
    const retry = await h.api('POST', '/admin/departments/rrb/deliveries/1/retry', { token: h.adminToken() });
    expect(retry.status).toBe(200);
    await deliverAll();
    expect(stub.received.map((r) => r.key)).toEqual(['rrb:1']);
    expect((await h.api('POST', '/admin/departments/rrb/deliveries/1/retry', { token: h.adminToken() })).status).toBe(409);
  });

  it('gives a new department the latest revision only', async () => {
    await h.published(1);
    await h.published(2);
    await register('late');
    await deliverAll();
    expect(stub.received.map((r) => r.key)).toEqual(['late:2']);
    expect(stub.badSignatures).toBe(0);
  });

  it('stops after the attempt limit when the department stays down', async () => {
    await register('rrb');
    stub.mode = 'down';
    await h.published(1);
    await deliverAll();
    const row = await h.pool.query(`SELECT status, attempts FROM department_deliveries`);
    expect(row.rows[0]).toMatchObject({ status: 'FAILED', attempts: 4 });
  });
});

describe('audit and access', () => {
  it('flags a sent message with no vendor reference and a failed sms with no fallback', async () => {
    const { applicantId, row } = await setup();
    await h.drain();
    await h.pool.query(`UPDATE notifications SET vendor_ref = NULL WHERE id = $1`, [row.id]);
    const first = await h.service.audit();
    expect(first.ok).toBe(false);
    expect(first.sentWithoutVendorRef).toEqual([row.id]);
    await h.pool.query(`UPDATE notifications SET vendor_ref = 'x', status = 'FAILED' WHERE id = $1`, [row.id]);
    const second = await h.service.audit();
    expect(second.failedSmsWithoutWhatsapp).toEqual([row.id]);
    expect(applicantId).toBeTruthy();
  });

  it('keeps admin routes behind the right roles', async () => {
    expect((await h.api('GET', '/admin/notifications/summary')).status).toBe(401);
    expect((await h.api('GET', '/admin/notifications/summary', { token: h.tokenFor('c-1', 'candidate') })).status).toBe(403);
    expect((await h.api('GET', '/admin/notifications/summary', { token: h.tokenFor('ops-1', 'ops') })).status).toBe(200);
    expect(
      (await h.api('PUT', '/admin/departments/x', { token: h.tokenFor('ops-1', 'ops'), body: { name: 'x', webhookUrl: 'http://localhost:1/x' } })).status,
    ).toBe(403);
    const bad = await h.api('PUT', '/admin/departments/x', { token: h.adminToken(), body: { name: 'x', webhookUrl: 'not a url' } });
    expect(bad.status).toBe(400);
  });
});

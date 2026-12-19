import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Clock } from '../../common/clock.js';
import { tx, type Client, type Pool } from '../../common/db.js';
import { envelopeSchema, type EventEnvelope } from '../../common/events.js';
import { HttpError } from '../../common/http.js';
import type { Logger } from '../../common/logger.js';
import { processOnce } from '../../common/inbox.js';
import { addEvent } from '../../common/outbox.js';
import { sign, verifySignature } from '../../common/signing.js';
import { sleep } from '../../common/util.js';
import type { NotificationsConfig } from './config.js';
import type { Channel, VendorClient } from './vendor.js';

const PRODUCER = 'notifications';
const CONSUMER = 'notifications';

const applicationCompletedSchema = z.object({
  applicantId: z.uuid(),
  fullName: z.string(),
  phone: z.string().nullish(),
});

const admitCardSchema = z.object({
  applicantId: z.uuid(),
  version: z.number().int(),
  rollNo: z.string(),
  centreName: z.string().nullish(),
  shift: z.number().int().nullish(),
});

const refundSchema = z.object({
  applicantId: z.uuid(),
  objectionId: z.string(),
  amountPaise: z.number().int(),
});

const resultsPublishedSchema = z.object({
  revision: z.number().int(),
  normalisationVersion: z.number().int(),
  candidates: z.number().int(),
  publishAt: z.string(),
  reason: z.string().nullish(),
  supersedes: z.number().int().nullish(),
});

export const departmentSchema = z.object({
  name: z.string().min(1).max(120),
  webhookUrl: z.url(),
});

const receiptSchema = z.object({
  messageId: z.string().min(1).max(100),
  clientRef: z.uuid(),
  status: z.enum(['DELIVERED', 'FAILED']),
  reason: z.string().max(300).optional(),
});

export type NotificationKind = 'ADMIT_CARD' | 'RESULT' | 'REFUND';

interface ClaimedRow {
  id: string;
  channel: Channel;
  body: string;
  attempts: number;
  phone: string | null;
}

class Bucket {
  private tokens: number;
  private last = Date.now();

  constructor(private readonly perSecond: number) {
    this.tokens = Math.max(perSecond, 0);
  }

  take(max: number): number {
    if (this.perSecond <= 0) {
      return max;
    }
    const now = Date.now();
    this.tokens = Math.min(this.perSecond, this.tokens + ((now - this.last) * this.perSecond) / 1000);
    this.last = now;
    const n = Math.min(Math.floor(this.tokens), max);
    this.tokens -= n;
    return n;
  }

  give(n: number): void {
    if (this.perSecond > 0 && n > 0) {
      this.tokens = Math.min(this.perSecond, this.tokens + n);
    }
  }
}

function backoffMs(base: number, attempts: number): number {
  const raw = Math.min(30000, base * 2 ** Math.max(attempts - 1, 0));
  return Math.round(raw * (0.8 + Math.random() * 0.4));
}

export class NotificationsService {
  private readonly buckets: Record<Channel, Bucket>;
  private readonly pausedUntil: Record<Channel, number> = { SMS: 0, WHATSAPP: 0 };

  constructor(
    private readonly deps: {
      pool: Pool;
      clock: Clock;
      logger: Logger;
      config: NotificationsConfig;
      vendor: VendorClient;
    },
  ) {
    this.buckets = {
      SMS: new Bucket(deps.config.smsPerSecond),
      WHATSAPP: new Bucket(deps.config.whatsappPerSecond),
    };
  }

  private async enqueue(
    client: Client,
    input: { applicantId: string; kind: NotificationKind; ref: string; body: string; phone: string | null },
  ): Promise<void> {
    await client.query(
      `INSERT INTO notifications (id, applicant_id, kind, ref, channel, status, body, last_error, finished_at)
       VALUES ($1, $2, $3, $4, 'SMS', $5, $6, $7, $8)
       ON CONFLICT (applicant_id, kind, ref, channel) DO NOTHING`,
      [
        randomUUID(),
        input.applicantId,
        input.kind,
        input.ref,
        input.phone ? 'PENDING' : 'SKIPPED',
        input.body,
        input.phone ? null : 'no phone number on file',
        input.phone ? null : new Date(),
      ],
    );
  }

  async handleRegistrationEvent(raw: EventEnvelope): Promise<boolean> {
    const event = envelopeSchema.parse(raw);
    if (event.type === 'ApplicationCompleted') {
      const p = applicationCompletedSchema.parse(event.payload);
      return processOnce(this.deps.pool, CONSUMER, event, async (client) => {
        await client.query(
          `INSERT INTO contacts (applicant_id, full_name, phone) VALUES ($1, $2, $3)
           ON CONFLICT (applicant_id) DO UPDATE
             SET full_name = EXCLUDED.full_name,
                 phone = COALESCE(EXCLUDED.phone, contacts.phone),
                 updated_at = now()`,
          [p.applicantId, p.fullName, p.phone ?? null],
        );
      });
    }
    if (event.type === 'RefundIssued') {
      const p = refundSchema.parse(event.payload);
      return processOnce(this.deps.pool, CONSUMER, event, async (client) => {
        const contact = await this.contact(client, p.applicantId);
        await this.enqueue(client, {
          applicantId: p.applicantId,
          kind: 'REFUND',
          ref: p.objectionId,
          body: `ParikshaHub: your refund of Rs ${(p.amountPaise / 100).toFixed(2)} for objection ${p.objectionId.slice(0, 8)} has been sent back to your original payment method.`,
          phone: contact.phone,
        });
      });
    }
    return false;
  }

  async handleAllocationEvent(raw: EventEnvelope): Promise<boolean> {
    const event = envelopeSchema.parse(raw);
    if (event.type !== 'AdmitCardIssued') {
      return false;
    }
    const p = admitCardSchema.parse(event.payload);
    return processOnce(this.deps.pool, CONSUMER, event, async (client) => {
      const contact = await this.contact(client, p.applicantId);
      await client.query(`UPDATE contacts SET roll_no = $2, updated_at = now() WHERE applicant_id = $1`, [
        p.applicantId,
        p.rollNo,
      ]);
      const where = p.centreName ? ` at ${p.centreName}` : '';
      const shift = p.shift ? `, shift ${p.shift}` : '';
      await this.enqueue(client, {
        applicantId: p.applicantId,
        kind: 'ADMIT_CARD',
        ref: `v${p.version}`,
        body: `ParikshaHub: your admit card is ready. Roll no ${p.rollNo}${where}${shift}. Download it from the candidate page.`,
        phone: contact.phone,
      });
    });
  }

  async handleResultsEvent(raw: EventEnvelope): Promise<boolean> {
    const event = envelopeSchema.parse(raw);
    if (event.type !== 'ResultsPublished') {
      return false;
    }
    const p = resultsPublishedSchema.parse(event.payload);
    return processOnce(this.deps.pool, CONSUMER, event, async (client) => {
      const notice = {
        revision: p.revision,
        normalisationVersion: p.normalisationVersion,
        candidates: p.candidates,
        publishAt: p.publishAt,
        supersedes: p.supersedes ?? null,
        reason: p.reason ?? null,
        meritListPath: `/merit?revision=${p.revision}`,
      };
      const inserted = await client.query(
        `INSERT INTO published_revisions (revision, notice) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [p.revision, JSON.stringify(notice)],
      );
      if (inserted.rowCount === 0) {
        return;
      }
      const revised = p.revision > 1;
      const template = revised
        ? 'ParikshaHub: results were revised after a key correction. Roll no %s, please check your result again with your date of birth.'
        : 'ParikshaHub: results are out. Roll no %s, check yours with your roll number and date of birth.';
      const ref = `r${p.revision}`;
      await client.query(
        `INSERT INTO notifications (id, applicant_id, kind, ref, channel, status, body)
         SELECT gen_random_uuid(), applicant_id, 'RESULT', $1, 'SMS', 'PENDING', format($2::text, roll_no)
         FROM contacts WHERE roll_no IS NOT NULL AND phone IS NOT NULL
         ON CONFLICT (applicant_id, kind, ref, channel) DO NOTHING`,
        [ref, template],
      );
      await client.query(
        `INSERT INTO notifications (id, applicant_id, kind, ref, channel, status, body, last_error, finished_at)
         SELECT gen_random_uuid(), applicant_id, 'RESULT', $1, 'SMS', 'SKIPPED', format($2::text, roll_no),
                'no phone number on file', now()
         FROM contacts WHERE roll_no IS NOT NULL AND phone IS NULL
         ON CONFLICT (applicant_id, kind, ref, channel) DO NOTHING`,
        [ref, template],
      );
      await client.query(
        `INSERT INTO department_deliveries (department_id, revision)
         SELECT id, $1 FROM departments ON CONFLICT DO NOTHING`,
        [p.revision],
      );
    });
  }

  private async contact(client: Client, applicantId: string): Promise<{ phone: string | null }> {
    const res = await client.query<{ phone: string | null }>(`SELECT phone FROM contacts WHERE applicant_id = $1`, [
      applicantId,
    ]);
    const row = res.rows[0];
    if (!row) {
      throw new Error(`contact for ${applicantId} is not known yet`);
    }
    return row;
  }

  private async closeChannel(
    client: Client,
    id: string,
    status: 'FAILED' | 'NO_RECEIPT',
    reason: string,
    from: string[],
  ): Promise<boolean> {
    const res = await client.query<{ applicant_id: string; kind: NotificationKind; ref: string; channel: Channel; body: string }>(
      `UPDATE notifications SET status = $2, last_error = $3, finished_at = now()
       WHERE id = $1 AND status = ANY($4::text[])
       RETURNING applicant_id, kind, ref, channel, body`,
      [id, status, reason, from],
    );
    const row = res.rows[0];
    if (!row) {
      return false;
    }
    if (row.channel === 'SMS') {
      await client.query(
        `INSERT INTO notifications (id, applicant_id, kind, ref, channel, status, body)
         VALUES ($1, $2, $3, $4, 'WHATSAPP', 'PENDING', $5)
         ON CONFLICT (applicant_id, kind, ref, channel) DO NOTHING`,
        [randomUUID(), row.applicant_id, row.kind, row.ref, row.body],
      );
    } else {
      await addEvent(
        client,
        PRODUCER,
        {
          type: 'NotificationGaveUp',
          aggregateId: row.applicant_id,
          payload: { applicantId: row.applicant_id, kind: row.kind, ref: row.ref, reason },
        },
        this.deps.clock.now(),
      );
    }
    return true;
  }

  private async reclaim(): Promise<void> {
    await this.deps.pool.query(
      `UPDATE notifications SET status = 'PENDING', next_attempt_at = now()
       WHERE status = 'SENDING' AND claimed_at < now() - ($1::int * interval '1 millisecond')`,
      [this.deps.config.claimTimeoutMs],
    );
  }

  private async expireReceipts(): Promise<number> {
    return tx(this.deps.pool, async (client) => {
      const due = await client.query<{ id: string }>(
        `SELECT id FROM notifications
         WHERE status = 'SENT' AND sent_at < now() - ($1::int * interval '1 millisecond')
         ORDER BY sent_at LIMIT 500 FOR UPDATE SKIP LOCKED`,
        [this.deps.config.receiptTimeoutMs],
      );
      let n = 0;
      for (const row of due.rows) {
        if (await this.closeChannel(client, row.id, 'NO_RECEIPT', 'no delivery receipt in time', ['SENT'])) {
          n += 1;
        }
      }
      return n;
    });
  }

  private async claim(channel: Channel, limit: number): Promise<ClaimedRow[]> {
    const res = await this.deps.pool.query<ClaimedRow>(
      `UPDATE notifications n
       SET status = 'SENDING', attempts = n.attempts + 1, claimed_at = now()
       FROM contacts c
       WHERE n.id IN (
               SELECT id FROM notifications
               WHERE status = 'PENDING' AND channel = $1 AND next_attempt_at <= now()
               ORDER BY next_attempt_at, created_at LIMIT $2 FOR UPDATE SKIP LOCKED)
         AND c.applicant_id = n.applicant_id
       RETURNING n.id, n.channel, n.body, n.attempts, c.phone`,
      [channel, limit],
    );
    return res.rows;
  }

  private async backToPending(id: string, delayMs: number, refundAttempt: boolean, reason: string): Promise<void> {
    await this.deps.pool.query(
      `UPDATE notifications
       SET status = 'PENDING', attempts = attempts - $3::int, last_error = $4,
           next_attempt_at = now() + ($2::int * interval '1 millisecond')
       WHERE id = $1 AND status = 'SENDING'`,
      [id, delayMs, refundAttempt ? 1 : 0, reason],
    );
  }

  private async markSent(id: string, vendorRef: string | null): Promise<void> {
    await this.deps.pool.query(
      `UPDATE notifications
       SET status = CASE WHEN status = 'SENDING' THEN 'SENT' ELSE status END,
           vendor_ref = COALESCE(vendor_ref, $2), sent_at = COALESCE(sent_at, now()), last_error = NULL
       WHERE id = $1 AND status IN ('SENDING', 'DELIVERED', 'FAILED')`,
      [id, vendorRef],
    );
  }

  private async fail(id: string, reason: string): Promise<void> {
    await tx(this.deps.pool, (client) => this.closeChannel(client, id, 'FAILED', reason, ['SENDING', 'SENT', 'PENDING']));
  }

  private async sendOne(row: ClaimedRow): Promise<void> {
    const { vendor } = this.deps;
    const paused = this.pausedUntil[row.channel] - Date.now();
    if (paused > 0) {
      await this.backToPending(row.id, paused, true, 'waiting out vendor rate limit');
      return;
    }
    if (!row.phone) {
      await this.fail(row.id, 'no phone number on file');
      return;
    }
    if (row.attempts > 1) {
      const seen = await vendor.lookup(row.channel, row.id);
      if (seen === null) {
        await this.retryLater(row, 'could not check with the vendor whether an earlier try went through');
        return;
      }
      if (seen.found) {
        await this.markSent(row.id, seen.messageId);
        return;
      }
    }
    const outcome = await vendor.send(row.channel, { to: row.phone, text: row.body, clientRef: row.id });
    if (outcome.kind === 'accepted') {
      await this.markSent(row.id, outcome.messageId);
      return;
    }
    if (outcome.kind === 'rate_limited') {
      this.pausedUntil[row.channel] = Math.max(this.pausedUntil[row.channel], Date.now() + outcome.retryAfterMs);
      await this.backToPending(row.id, outcome.retryAfterMs, true, 'vendor rate limit');
      return;
    }
    if (outcome.kind === 'rejected') {
      await this.fail(row.id, outcome.reason);
      return;
    }
    await this.retryLater(row, outcome.reason);
  }

  private async retryLater(row: ClaimedRow, reason: string): Promise<void> {
    const { config } = this.deps;
    if (row.attempts >= config.maxAttempts) {
      await this.fail(row.id, `gave up after ${row.attempts} tries: ${reason}`);
      return;
    }
    await this.backToPending(row.id, backoffMs(config.backoffBaseMs, row.attempts), false, reason);
  }

  private async sendMany(rows: ClaimedRow[]): Promise<void> {
    const queue = [...rows];
    const workers = Array.from({ length: Math.min(10, queue.length) }, async () => {
      for (;;) {
        const row = queue.shift();
        if (!row) {
          return;
        }
        try {
          await this.sendOne(row);
        } catch (err) {
          this.deps.logger.error({ err, id: row.id }, 'sending a notification failed, it will be reclaimed');
        }
      }
    });
    await Promise.all(workers);
  }

  async sendDue(): Promise<number> {
    await this.reclaim();
    await this.expireReceipts();
    let total = 0;
    for (const channel of ['SMS', 'WHATSAPP'] as const) {
      if (this.pausedUntil[channel] > Date.now()) {
        continue;
      }
      const want = this.buckets[channel].take(this.deps.config.senderBatch);
      if (want === 0) {
        continue;
      }
      const rows = await this.claim(channel, want);
      this.buckets[channel].give(want - rows.length);
      if (rows.length === 0) {
        continue;
      }
      total += rows.length;
      await this.sendMany(rows);
    }
    return total;
  }

  startSender(pollMs: number): { stop(): Promise<void> } {
    let running = true;
    const loop = (async () => {
      while (running) {
        let did = 0;
        try {
          did = await this.sendDue();
        } catch (err) {
          this.deps.logger.error({ err }, 'send cycle failed');
        }
        if (did === 0) {
          await sleep(pollMs);
        }
      }
    })();
    return {
      stop: async () => {
        running = false;
        await loop;
      },
    };
  }

  async recordReceipt(channelName: string, raw: Buffer | undefined, signature: string | undefined, body: unknown) {
    if (!raw || !verifySignature(this.deps.config.vendorSecret, raw, signature)) {
      throw new HttpError(401, 'bad signature', 'bad_signature');
    }
    const channel = channelName === 'sms' ? 'SMS' : channelName === 'whatsapp' ? 'WHATSAPP' : null;
    if (!channel) {
      throw new HttpError(404, 'unknown channel', 'not_found');
    }
    const r = receiptSchema.parse(body);
    return tx(this.deps.pool, async (client) => {
      const found = await client.query<{ status: string; channel: Channel }>(
        `SELECT status, channel FROM notifications WHERE id = $1 FOR UPDATE`,
        [r.clientRef],
      );
      const row = found.rows[0];
      if (!row || row.channel !== channel) {
        return { ok: true, ignored: true };
      }
      if (r.status === 'DELIVERED') {
        const res = await client.query(
          `UPDATE notifications
           SET status = 'DELIVERED', delivered_at = COALESCE(delivered_at, now()),
               finished_at = COALESCE(finished_at, now()), vendor_ref = COALESCE(vendor_ref, $2), last_error = NULL
           WHERE id = $1 AND status NOT IN ('SKIPPED', 'DELIVERED')`,
          [r.clientRef, r.messageId],
        );
        return { ok: true, applied: (res.rowCount ?? 0) > 0 };
      }
      const closed = await this.closeChannel(client, r.clientRef, 'FAILED', r.reason ?? 'vendor reported a failure', [
        'PENDING',
        'SENDING',
        'SENT',
      ]);
      if (closed) {
        await client.query(`UPDATE notifications SET vendor_ref = COALESCE(vendor_ref, $2) WHERE id = $1`, [
          r.clientRef,
          r.messageId,
        ]);
      }
      return { ok: true, applied: closed };
    });
  }

  async putDepartment(id: string, input: z.infer<typeof departmentSchema>) {
    return tx(this.deps.pool, async (client) => {
      await client.query(
        `INSERT INTO departments (id, name, webhook_url) VALUES ($1, $2, $3)
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, webhook_url = EXCLUDED.webhook_url`,
        [id, input.name, input.webhookUrl],
      );
      await client.query(
        `INSERT INTO department_deliveries (department_id, revision)
         SELECT $1, max(revision) FROM published_revisions HAVING max(revision) IS NOT NULL
         ON CONFLICT DO NOTHING`,
        [id],
      );
      return { id, name: input.name, webhookUrl: input.webhookUrl };
    });
  }

  async listDepartments() {
    const res = await this.deps.pool.query(
      `SELECT d.id, d.name, d.webhook_url AS "webhookUrl",
              (SELECT max(revision) FROM department_deliveries x WHERE x.department_id = d.id AND x.status = 'DELIVERED')
                AS "lastDeliveredRevision"
       FROM departments d ORDER BY d.id`,
    );
    return { departments: res.rows };
  }

  async listDeliveries(revision: number | null) {
    const res = await this.deps.pool.query(
      `SELECT department_id AS "departmentId", revision, status, attempts, last_error AS "lastError",
              delivered_at AS "deliveredAt"
       FROM department_deliveries WHERE $1::int IS NULL OR revision = $1
       ORDER BY department_id, revision`,
      [revision],
    );
    return { deliveries: res.rows };
  }

  async retryDelivery(departmentId: string, revision: number) {
    const res = await this.deps.pool.query(
      `UPDATE department_deliveries SET status = 'PENDING', attempts = 0, next_attempt_at = now(), last_error = NULL
       WHERE department_id = $1 AND revision = $2 AND status = 'FAILED'`,
      [departmentId, revision],
    );
    if ((res.rowCount ?? 0) === 0) {
      throw new HttpError(409, 'only a failed delivery can be retried', 'not_failed');
    }
    return { departmentId, revision, status: 'PENDING' };
  }

  private async deliverBatch(): Promise<{ departmentId: string; revision: number; attempts: number }[]> {
    return tx(this.deps.pool, async (client) => {
      await client.query(
        `UPDATE department_deliveries d SET status = 'SUPERSEDED'
         WHERE d.status = 'PENDING'
           AND EXISTS (SELECT 1 FROM department_deliveries n
                       WHERE n.department_id = d.department_id AND n.revision > d.revision
                         AND n.status IN ('PENDING', 'SENDING', 'DELIVERED'))`,
      );
      await client.query(
        `UPDATE department_deliveries SET status = 'PENDING', next_attempt_at = now()
         WHERE status = 'SENDING' AND claimed_at < now() - ($1::int * interval '1 millisecond')`,
        [this.deps.config.claimTimeoutMs],
      );
      const res = await client.query<{ departmentId: string; revision: number; attempts: number }>(
        `UPDATE department_deliveries d
         SET status = 'SENDING', attempts = d.attempts + 1, claimed_at = now()
         FROM (SELECT DISTINCT ON (department_id) department_id, revision
               FROM department_deliveries p
               WHERE p.status = 'PENDING' AND p.next_attempt_at <= now()
                 AND NOT EXISTS (SELECT 1 FROM department_deliveries s
                                 WHERE s.department_id = p.department_id AND s.status = 'SENDING')
               ORDER BY department_id, revision DESC) pick
         WHERE d.department_id = pick.department_id AND d.revision = pick.revision AND d.status = 'PENDING'
         RETURNING d.department_id AS "departmentId", d.revision, d.attempts`,
      );
      return res.rows;
    });
  }

  private async deliverOne(job: { departmentId: string; revision: number; attempts: number }): Promise<void> {
    const { pool, config, clock } = this.deps;
    const dept = await pool.query<{ webhook_url: string }>(`SELECT webhook_url FROM departments WHERE id = $1`, [
      job.departmentId,
    ]);
    const notice = await pool.query<{ notice: Record<string, unknown> }>(
      `SELECT notice FROM published_revisions WHERE revision = $1`,
      [job.revision],
    );
    const url = dept.rows[0]?.webhook_url;
    const body = notice.rows[0]?.notice;
    const finish = async (status: 'DELIVERED' | 'FAILED', error: string | null) => {
      await tx(pool, async (client) => {
        const res = await client.query(
          `UPDATE department_deliveries
           SET status = $3, last_error = $4, delivered_at = CASE WHEN $3 = 'DELIVERED' THEN now() ELSE delivered_at END
           WHERE department_id = $1 AND revision = $2 AND status = 'SENDING'`,
          [job.departmentId, job.revision, status, error],
        );
        if ((res.rowCount ?? 0) === 0) {
          return;
        }
        await addEvent(
          client,
          PRODUCER,
          {
            type: status === 'DELIVERED' ? 'DepartmentNoticeDelivered' : 'DepartmentNoticeFailed',
            aggregateId: `${job.departmentId}:${job.revision}`,
            payload: { departmentId: job.departmentId, revision: job.revision, attempts: job.attempts, error },
          },
          clock.now(),
        );
      });
    };
    if (!url || !body) {
      await finish('FAILED', url ? 'revision notice is missing' : 'department is not registered');
      return;
    }
    const raw = JSON.stringify(body);
    let failure: string;
    let permanent = false;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': `${job.departmentId}:${job.revision}`,
          'x-signature': sign(config.departmentSecret, raw),
        },
        body: raw,
        signal: AbortSignal.timeout(config.deptTimeoutMs),
      });
      if (res.ok) {
        await finish('DELIVERED', null);
        return;
      }
      failure = `department answered ${res.status}`;
      permanent = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
    } catch (err) {
      failure = err instanceof Error ? err.message : 'request failed';
    }
    if (permanent || job.attempts >= config.deptMaxAttempts) {
      await finish('FAILED', permanent ? failure : `gave up after ${job.attempts} tries: ${failure}`);
      return;
    }
    await pool.query(
      `UPDATE department_deliveries
       SET status = 'PENDING', last_error = $3, next_attempt_at = now() + ($4::int * interval '1 millisecond')
       WHERE department_id = $1 AND revision = $2 AND status = 'SENDING'`,
      [job.departmentId, job.revision, failure, backoffMs(config.deptBackoffBaseMs, job.attempts)],
    );
  }

  async deliverDue(): Promise<number> {
    const jobs = await this.deliverBatch();
    await Promise.all(
      jobs.map((job) =>
        this.deliverOne(job).catch((err) => {
          this.deps.logger.error({ err, job }, 'department delivery failed, it will be reclaimed');
        }),
      ),
    );
    return jobs.length;
  }

  startDeliverer(pollMs: number): { stop(): Promise<void> } {
    let running = true;
    const loop = (async () => {
      while (running) {
        let did = 0;
        try {
          did = await this.deliverDue();
        } catch (err) {
          this.deps.logger.error({ err }, 'department delivery cycle failed');
        }
        if (did === 0) {
          await sleep(pollMs);
        }
      }
    })();
    return {
      stop: async () => {
        running = false;
        await loop;
      },
    };
  }

  async summary() {
    const { pool } = this.deps;
    const notes = await pool.query<{ kind: string; channel: string; status: string; n: number }>(
      `SELECT kind, channel, status, count(*)::int AS n FROM notifications GROUP BY kind, channel, status
       ORDER BY kind, channel, status`,
    );
    const deliveries = await pool.query<{ revision: number; status: string; n: number }>(
      `SELECT revision, status, count(*)::int AS n FROM department_deliveries GROUP BY revision, status
       ORDER BY revision, status`,
    );
    const open = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM notifications WHERE status IN ('PENDING', 'SENDING', 'SENT')`,
    );
    return { notifications: notes.rows, departmentDeliveries: deliveries.rows, openNotifications: open.rows[0]?.n ?? 0 };
  }

  async forApplicant(applicantId: string) {
    const res = await this.deps.pool.query(
      `SELECT id, kind, ref, channel, status, attempts, vendor_ref AS "vendorRef", last_error AS "lastError",
              created_at AS "createdAt", delivered_at AS "deliveredAt"
       FROM notifications WHERE applicant_id = $1 ORDER BY created_at, channel`,
      [applicantId],
    );
    return { notifications: res.rows };
  }

  async audit() {
    const { pool, config } = this.deps;
    const stuck = await pool.query<{ id: string }>(
      `SELECT id FROM notifications
       WHERE status = 'SENDING' AND claimed_at < now() - ($1::int * interval '1 millisecond') * 2 LIMIT 20`,
      [config.claimTimeoutMs],
    );
    const noRef = await pool.query<{ id: string }>(
      `SELECT id FROM notifications WHERE status IN ('SENT', 'DELIVERED') AND vendor_ref IS NULL LIMIT 20`,
    );
    const noFallback = await pool.query<{ id: string }>(
      `SELECT n.id FROM notifications n
       WHERE n.channel = 'SMS' AND n.status IN ('FAILED', 'NO_RECEIPT')
         AND NOT EXISTS (SELECT 1 FROM notifications w WHERE w.applicant_id = n.applicant_id AND w.kind = n.kind
                         AND w.ref = n.ref AND w.channel = 'WHATSAPP') LIMIT 20`,
    );
    const tooMany = await pool.query<{ id: string }>(
      `SELECT id FROM notifications WHERE attempts > $1 LIMIT 20`,
      [config.maxAttempts],
    );
    const missing = await pool.query<{ id: string }>(
      `SELECT d.id FROM departments d
       WHERE (SELECT max(revision) FROM published_revisions) IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM department_deliveries x WHERE x.department_id = d.id
                         AND x.revision = (SELECT max(revision) FROM published_revisions))`,
    );
    const outOfOrder = await pool.query<{ department_id: string }>(
      `SELECT DISTINCT a.department_id FROM department_deliveries a
       JOIN department_deliveries b ON b.department_id = a.department_id AND b.revision > a.revision
       WHERE a.status = 'DELIVERED' AND b.status = 'DELIVERED' AND a.delivered_at > b.delivered_at`,
    );
    const stale = await pool.query<{ department_id: string }>(
      `SELECT department_id FROM department_deliveries
       WHERE status = 'PENDING' AND next_attempt_at < now() - interval '10 minutes'`,
    );
    const report = {
      stuckSending: stuck.rows.map((r) => r.id),
      sentWithoutVendorRef: noRef.rows.map((r) => r.id),
      failedSmsWithoutWhatsapp: noFallback.rows.map((r) => r.id),
      overAttempted: tooMany.rows.map((r) => r.id),
      departmentsMissingLatestRevision: missing.rows.map((r) => r.id),
      departmentsDeliveredOutOfOrder: outOfOrder.rows.map((r) => r.department_id),
      departmentDeliveriesOverdue: stale.rows.map((r) => r.department_id),
    };
    const ok = Object.values(report).every((list) => list.length === 0);
    return { ok, ...report };
  }
}

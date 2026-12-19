import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Clock } from '../../common/clock.js';
import { tx, type Client, type Pool } from '../../common/db.js';
import { HttpError } from '../../common/http.js';
import type { Logger } from '../../common/logger.js';
import { addEvent } from '../../common/outbox.js';
import { verifySignature } from '../../common/signing.js';
import { PRODUCER } from './applicants.js';
import type { RegistrationConfig } from './config.js';
import { applicationCompletedPayload, type ApplicantRow } from './events.js';
import type { GatewayClient } from './gateway.js';

export interface PaymentRow {
  id: string;
  applicant_id: string;
  purpose: string;
  objection_id: string | null;
  amount_paise: number;
  status: string;
  idempotency_key: string;
  gateway_ref: string | null;
  created_at: Date;
}

export interface PaymentView {
  paymentId: string | null;
  status: string;
  gatewayRef: string | null;
  amountPaise: number;
}

export interface PaymentDeps {
  pool: Pool;
  clock: Clock;
  gateway: GatewayClient;
  config: RegistrationConfig;
  logger: Logger;
}

type Terminal = 'SUCCEEDED' | 'FAILED' | 'DISPUTED';

const callbackSchema = z.object({
  eventId: z.string().min(1),
  reference: z.uuid(),
  gatewayRef: z.string().min(1),
  status: z.enum(['SUCCEEDED', 'FAILED']),
  amountPaise: z.number().int().positive(),
});

function toView(row: PaymentRow): PaymentView {
  return {
    paymentId: row.id,
    status: row.status,
    gatewayRef: row.gateway_ref,
    amountPaise: row.amount_paise,
  };
}

export class PaymentService {
  constructor(private readonly deps: PaymentDeps) {}

  async startFeePayment(applicantId: string): Promise<PaymentView> {
    const { pool, clock, config } = this.deps;
    const outcome = await tx(pool, async (client) => {
      const applicant = await client.query<ApplicantRow>(
        `SELECT * FROM applicants WHERE id = $1 FOR UPDATE`,
        [applicantId],
      );
      const row = applicant.rows[0];
      if (!row) {
        throw new HttpError(404, 'applicant not found', 'not_found');
      }
      const live = await client.query<PaymentRow>(
        `SELECT * FROM payments
         WHERE applicant_id = $1 AND purpose = 'EXAM_FEE'
           AND status IN ('PENDING', 'SUCCEEDED', 'DISPUTED')`,
        [applicantId],
      );
      const existing = live.rows[0];
      if (existing) {
        return { kind: 'existing' as const, payment: existing };
      }
      if (row.status === 'COMPLETE') {
        return { kind: 'waived' as const };
      }
      const attempts = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM payments WHERE applicant_id = $1 AND purpose = 'EXAM_FEE'`,
        [applicantId],
      );
      const attempt = (attempts.rows[0]?.n ?? 0) + 1;
      const now = clock.now();
      const inserted = await client.query<PaymentRow>(
        `INSERT INTO payments
           (id, applicant_id, purpose, amount_paise, status, idempotency_key, created_at, updated_at)
         VALUES ($1, $2, 'EXAM_FEE', $3, 'PENDING', $4, $5, $5)
         RETURNING *`,
        [randomUUID(), applicantId, config.feePaise, `exam-fee:${applicantId}:${attempt}`, now],
      );
      const payment = inserted.rows[0];
      if (!payment) {
        throw new Error('payment insert returned nothing');
      }
      return { kind: 'new' as const, payment };
    });
    if (outcome.kind === 'waived') {
      return { paymentId: null, status: 'WAIVED', gatewayRef: null, amountPaise: 0 };
    }
    if (outcome.payment.status === 'PENDING' && !outcome.payment.gateway_ref) {
      return toView(await this.createAtGateway(outcome.payment));
    }
    return toView(outcome.payment);
  }

  async startObjectionFeePayment(applicantId: string, objectionId: string): Promise<PaymentView> {
    const { pool, clock, config } = this.deps;
    const outcome = await tx(pool, async (client) => {
      const found = await client.query<{ id: string; status: string }>(
        `SELECT id, status FROM objections WHERE id = $1 AND applicant_id = $2 FOR UPDATE`,
        [objectionId, applicantId],
      );
      const objection = found.rows[0];
      if (!objection) {
        throw new HttpError(404, 'objection not found', 'not_found');
      }
      const live = await client.query<PaymentRow>(
        `SELECT * FROM payments
         WHERE objection_id = $1 AND purpose = 'OBJECTION_FEE'
           AND status IN ('PENDING', 'SUCCEEDED', 'DISPUTED')`,
        [objectionId],
      );
      const existing = live.rows[0];
      if (existing) {
        return existing;
      }
      if (objection.status !== 'RAISED') {
        throw new HttpError(409, 'this objection has already been decided', 'objection_closed');
      }
      const attempts = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM payments WHERE objection_id = $1 AND purpose = 'OBJECTION_FEE'`,
        [objectionId],
      );
      const attempt = (attempts.rows[0]?.n ?? 0) + 1;
      const now = clock.now();
      const inserted = await client.query<PaymentRow>(
        `INSERT INTO payments
           (id, applicant_id, purpose, objection_id, amount_paise, status, idempotency_key, created_at, updated_at)
         VALUES ($1, $2, 'OBJECTION_FEE', $3, $4, 'PENDING', $5, $6, $6)
         RETURNING *`,
        [
          randomUUID(),
          applicantId,
          objectionId,
          config.objectionFeePaise,
          `objection-fee:${objectionId}:${attempt}`,
          now,
        ],
      );
      const payment = inserted.rows[0];
      if (!payment) {
        throw new Error('payment insert returned nothing');
      }
      return payment;
    });
    if (outcome.status === 'PENDING' && !outcome.gateway_ref) {
      return toView(await this.createAtGateway(outcome));
    }
    return toView(outcome);
  }

  async getObjectionFeePayment(objectionId: string, applicantId: string | null): Promise<PaymentView> {
    const result = await this.deps.pool.query<PaymentRow>(
      `SELECT * FROM payments
       WHERE objection_id = $1 AND purpose = 'OBJECTION_FEE' AND ($2::uuid IS NULL OR applicant_id = $2)
       ORDER BY created_at DESC LIMIT 1`,
      [objectionId, applicantId],
    );
    const row = result.rows[0];
    if (!row) {
      throw new HttpError(404, 'no fee payment for this objection yet', 'not_found');
    }
    return toView(row);
  }

  private async createAtGateway(payment: PaymentRow): Promise<PaymentRow> {
    const { pool, clock, gateway, config, logger } = this.deps;
    try {
      const created = await gateway.createPayment({
        idempotencyKey: payment.idempotency_key,
        reference: payment.id,
        customerRef: payment.applicant_id,
        amountPaise: payment.amount_paise,
        callbackUrl: `${config.publicBaseUrl}/gateway/callback`,
      });
      const updated = await pool.query<PaymentRow>(
        `UPDATE payments SET gateway_ref = $2, updated_at = $3
         WHERE id = $1 AND gateway_ref IS NULL
         RETURNING *`,
        [payment.id, created.gatewayRef, clock.now()],
      );
      return updated.rows[0] ?? payment;
    } catch (err) {
      logger.warn({ err, paymentId: payment.id }, 'gateway create did not complete, payment stays pending');
      return payment;
    }
  }

  async getFeePayment(applicantId: string): Promise<PaymentView> {
    const result = await this.deps.pool.query<PaymentRow>(
      `SELECT * FROM payments WHERE applicant_id = $1 AND purpose = 'EXAM_FEE'
       ORDER BY created_at DESC LIMIT 1`,
      [applicantId],
    );
    const row = result.rows[0];
    if (!row) {
      const applicant = await this.deps.pool.query<{ status: string }>(
        `SELECT status FROM applicants WHERE id = $1`,
        [applicantId],
      );
      if (applicant.rows[0]?.status === 'COMPLETE') {
        return { paymentId: null, status: 'WAIVED', gatewayRef: null, amountPaise: 0 };
      }
      throw new HttpError(404, 'no fee payment yet', 'not_found');
    }
    return toView(row);
  }

  async handleCallback(
    rawBody: Buffer | undefined,
    signature: string | undefined,
  ): Promise<{ result: string; paymentStatus: string | null }> {
    const { pool, config, logger } = this.deps;
    if (!rawBody || !verifySignature(config.gatewaySecret, rawBody, signature)) {
      throw new HttpError(401, 'bad signature', 'bad_signature');
    }
    let json: unknown;
    try {
      json = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new HttpError(400, 'body is not json', 'bad_body');
    }
    const parsed = callbackSchema.parse(json);
    const known = await pool.query(`SELECT 1 FROM payments WHERE id = $1`, [parsed.reference]);
    if (known.rowCount === 0) {
      logger.warn({ reference: parsed.reference }, 'callback for unknown payment');
      return { result: 'unknown_payment', paymentStatus: null };
    }
    const inserted = await pool.query(
      `INSERT INTO gateway_events (gateway_event_id, payment_id, payload)
       VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
      [parsed.eventId, parsed.reference, JSON.stringify(parsed)],
    );
    const status = await this.resolvePayment(parsed.reference, parsed.status);
    return { result: inserted.rowCount === 0 ? 'duplicate' : 'processed', paymentStatus: status };
  }

  async resolvePayment(
    paymentId: string,
    claimed?: 'SUCCEEDED' | 'FAILED',
  ): Promise<string | null> {
    const { pool, gateway, clock, config, logger } = this.deps;
    const found = await pool.query<PaymentRow>(`SELECT * FROM payments WHERE id = $1`, [paymentId]);
    const row = found.rows[0];
    if (!row) {
      return null;
    }
    const lateSuccessOnFailed = row.status === 'FAILED' && claimed === 'SUCCEEDED';
    if (row.status !== 'PENDING' && !lateSuccessOnFailed) {
      return row.status;
    }
    let answer;
    try {
      answer = await gateway.queryByReference(paymentId);
    } catch (err) {
      logger.warn({ err, paymentId }, 'gateway status query failed, leaving payment as it is');
      return row.status;
    }
    if (lateSuccessOnFailed) {
      if (answer.status === 'SUCCEEDED') {
        await this.transition(paymentId, 'FAILED', 'DISPUTED', answer.gatewayRef);
        return 'DISPUTED';
      }
      return row.status;
    }
    if (answer.status === 'SUCCEEDED') {
      await this.transition(paymentId, 'PENDING', 'SUCCEEDED', answer.gatewayRef);
    } else if (answer.status === 'FAILED') {
      const to = claimed === 'SUCCEEDED' ? 'DISPUTED' : 'FAILED';
      await this.transition(paymentId, 'PENDING', to, answer.gatewayRef);
    } else if (answer.status === 'NOT_FOUND') {
      const ageMs = clock.now().getTime() - row.created_at.getTime();
      if (claimed !== 'SUCCEEDED' && ageMs > config.notFoundGraceMs) {
        await this.transition(paymentId, 'PENDING', 'FAILED');
      }
    }
    const after = await pool.query<{ status: string }>(
      `SELECT status FROM payments WHERE id = $1`,
      [paymentId],
    );
    return after.rows[0]?.status ?? null;
  }

  async transition(
    paymentId: string,
    from: string,
    to: Terminal,
    gatewayRef?: string,
  ): Promise<boolean> {
    const { pool, clock } = this.deps;
    return tx(pool, async (client) => {
      const now = clock.now();
      const updated = await client.query<PaymentRow>(
        `UPDATE payments
         SET status = $2, gateway_ref = COALESCE($4, gateway_ref), updated_at = $5, resolved_at = $5
         WHERE id = $1 AND status = $3
         RETURNING *`,
        [paymentId, to, from, gatewayRef ?? null, now],
      );
      const payment = updated.rows[0];
      if (!payment) {
        return false;
      }
      if (to === 'SUCCEEDED') {
        await this.onSucceeded(client, payment, now);
      } else {
        await addEvent(
          client,
          PRODUCER,
          {
            type: to === 'FAILED' ? 'PaymentFailed' : 'PaymentDisputed',
            aggregateId: payment.applicant_id,
            payload: {
              applicantId: payment.applicant_id,
              paymentId: payment.id,
              purpose: payment.purpose,
            },
          },
          now,
        );
      }
      return true;
    });
  }

  private async onSucceeded(client: Client, payment: PaymentRow, now: Date): Promise<void> {
    if (payment.purpose === 'EXAM_FEE') {
      await addEvent(
        client,
        PRODUCER,
        {
          type: 'FeePaid',
          aggregateId: payment.applicant_id,
          payload: {
            applicantId: payment.applicant_id,
            paymentId: payment.id,
            amountPaise: payment.amount_paise,
          },
        },
        now,
      );
      const completed = await client.query<ApplicantRow>(
        `UPDATE applicants SET status = 'COMPLETE' WHERE id = $1 AND status = 'REGISTERED' RETURNING *`,
        [payment.applicant_id],
      );
      const applicant = completed.rows[0];
      if (applicant) {
        await addEvent(
          client,
          PRODUCER,
          {
            type: 'ApplicationCompleted',
            aggregateId: payment.applicant_id,
            payload: applicationCompletedPayload(applicant, 'PAID'),
          },
          now,
        );
      }
      return;
    }
    await addEvent(
      client,
      PRODUCER,
      {
        type: 'ObjectionFeePaid',
        aggregateId: payment.objection_id ?? payment.id,
        payload: {
          applicantId: payment.applicant_id,
          objectionId: payment.objection_id,
          paymentId: payment.id,
          amountPaise: payment.amount_paise,
        },
      },
      now,
    );
  }

  async resolveDispute(paymentId: string, outcome: 'SUCCEEDED' | 'FAILED'): Promise<boolean> {
    return this.transition(paymentId, 'DISPUTED', outcome);
  }

  async sweepOnce(): Promise<number> {
    const { pool, clock, config } = this.deps;
    const cutoff = new Date(clock.now().getTime() - config.sweepMinAgeMs);
    const stale = await pool.query<{ id: string }>(
      `SELECT id FROM payments WHERE status = 'PENDING' AND created_at <= $1
       ORDER BY created_at LIMIT 100`,
      [cutoff],
    );
    for (const { id } of stale.rows) {
      await this.resolvePayment(id);
    }
    return stale.rows.length;
  }
}

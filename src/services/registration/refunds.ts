import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { tx, type Pool } from '../../common/db.js';
import { envelopeSchema, type EventEnvelope } from '../../common/events.js';
import { addEvent } from '../../common/outbox.js';
import { processOnce } from '../../common/inbox.js';
import { PRODUCER } from './applicants.js';
import { GatewayRejected } from './gateway.js';
import type { PaymentDeps } from './payments.js';

export interface RefundRow {
  id: string;
  objection_id: string;
  payment_id: string;
  applicant_id: string;
  amount_paise: number;
  status: string;
  gateway_ref: string | null;
  attempts: number;
  last_error: string | null;
  created_at: Date;
  resolved_at: Date | null;
}

export interface RefundView {
  refundId: string;
  objectionId: string;
  amountPaise: number;
  status: string;
  attempts: number;
}

export interface RefundAudit {
  ok: boolean;
  refundsForObjectionsNotUpheld: string[];
  upheldWithPaidFeeButNoRefund: string[];
  refundAmountNotEqualToFee: string[];
  succeededRefundsWithoutSucceededPayment: string[];
  objectionsWithMoreThanOneRefundIssuedEvent: string[];
  refundsWithoutIssuedEvent: string[];
}

const objectionEventSchema = z.object({
  objectionId: z.uuid(),
  applicantId: z.uuid(),
});

const HANDLED = new Set(['ObjectionRaised', 'ObjectionUpheld', 'ObjectionRejected']);

function toView(row: RefundRow): RefundView {
  return {
    refundId: row.id,
    objectionId: row.objection_id,
    amountPaise: row.amount_paise,
    status: row.status,
    attempts: row.attempts,
  };
}

export class RefundService {
  constructor(private readonly deps: PaymentDeps) {}

  async handleScoringEvent(raw: EventEnvelope): Promise<boolean> {
    const event = envelopeSchema.parse(raw);
    if (!HANDLED.has(event.type)) {
      return false;
    }
    const payload = objectionEventSchema.parse(event.payload);
    const { pool, clock } = this.deps;
    return processOnce(pool, 'registration', event, async (client) => {
      if (event.type === 'ObjectionRaised') {
        await client.query(
          `INSERT INTO objections (id, applicant_id) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`,
          [payload.objectionId, payload.applicantId],
        );
        return;
      }
      const found = await client.query<{ status: string }>(
        `SELECT status FROM objections WHERE id = $1 FOR UPDATE`,
        [payload.objectionId],
      );
      const objection = found.rows[0];
      if (!objection) {
        throw new Error(`${event.type} arrived for an objection this service has not seen yet`);
      }
      if (event.type === 'ObjectionRejected') {
        if (objection.status === 'UPHELD') {
          throw new Error('a rejection arrived for an objection that was upheld');
        }
        await client.query(`UPDATE objections SET status = 'REJECTED' WHERE id = $1`, [payload.objectionId]);
        return;
      }
      if (objection.status === 'REJECTED') {
        throw new Error('an upheld event arrived for an objection that was rejected');
      }
      await client.query(`UPDATE objections SET status = 'UPHELD' WHERE id = $1`, [payload.objectionId]);
      const paid = await client.query<{ id: string; amount_paise: number }>(
        `SELECT id, amount_paise FROM payments
         WHERE objection_id = $1 AND purpose = 'OBJECTION_FEE' AND status = 'SUCCEEDED'`,
        [payload.objectionId],
      );
      const payment = paid.rows[0];
      if (!payment) {
        throw new Error('an upheld objection has no succeeded fee payment to refund');
      }
      const now = clock.now();
      await client.query(
        `INSERT INTO refunds (id, objection_id, payment_id, applicant_id, amount_paise, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $6)
         ON CONFLICT (objection_id) DO NOTHING`,
        [randomUUID(), payload.objectionId, payment.id, payload.applicantId, payment.amount_paise, now],
      );
    });
  }

  async sweepOnce(): Promise<number> {
    const { pool } = this.deps;
    const due = await pool.query<RefundRow>(
      `SELECT * FROM refunds WHERE status = 'PENDING' ORDER BY created_at LIMIT 100`,
    );
    for (const row of due.rows) {
      await this.process(row);
    }
    return due.rows.length;
  }

  private async process(row: RefundRow): Promise<void> {
    const { pool, gateway, clock, logger } = this.deps;
    let answer: { status: string; gatewayRef?: string };
    try {
      answer = row.gateway_ref
        ? await gateway.queryRefund(row.id)
        : await gateway.createRefund({
            idempotencyKey: `refund:${row.id}`,
            reference: row.id,
            paymentReference: row.payment_id,
            amountPaise: row.amount_paise,
          });
    } catch (err) {
      if (err instanceof GatewayRejected) {
        logger.error({ err, refundId: row.id }, 'gateway refused the refund');
        await this.settle(row.id, 'FAILED', undefined, err.message);
        return;
      }
      logger.warn({ err, refundId: row.id }, 'refund call did not complete, it stays pending');
      await pool.query(
        `UPDATE refunds SET attempts = attempts + 1, last_error = $2, updated_at = $3
         WHERE id = $1 AND status = 'PENDING'`,
        [row.id, String(err), clock.now()],
      );
      return;
    }
    if (answer.status === 'SUCCEEDED') {
      await this.settle(row.id, 'SUCCEEDED', answer.gatewayRef);
    } else if (answer.status === 'FAILED') {
      await this.settle(row.id, 'FAILED', answer.gatewayRef, 'gateway reported the refund as failed');
    } else if (answer.gatewayRef && !row.gateway_ref) {
      await pool.query(
        `UPDATE refunds SET gateway_ref = $2, updated_at = $3
         WHERE id = $1 AND status = 'PENDING' AND gateway_ref IS NULL`,
        [row.id, answer.gatewayRef, clock.now()],
      );
    }
  }

  async settle(
    refundId: string,
    to: 'SUCCEEDED' | 'FAILED',
    gatewayRef?: string,
    error?: string,
  ): Promise<boolean> {
    const { pool, clock } = this.deps;
    return tx(pool, async (client) => {
      const now = clock.now();
      const updated = await client.query<RefundRow>(
        `UPDATE refunds
         SET status = $2, gateway_ref = COALESCE($3, gateway_ref), last_error = COALESCE($4, last_error),
             updated_at = $5, resolved_at = $5
         WHERE id = $1 AND status = 'PENDING'
         RETURNING *`,
        [refundId, to, gatewayRef ?? null, error ?? null, now],
      );
      const refund = updated.rows[0];
      if (!refund) {
        return false;
      }
      await addEvent(
        client,
        PRODUCER,
        {
          type: to === 'SUCCEEDED' ? 'RefundIssued' : 'RefundFailed',
          aggregateId: refund.objection_id,
          payload: {
            refundId: refund.id,
            objectionId: refund.objection_id,
            applicantId: refund.applicant_id,
            paymentId: refund.payment_id,
            amountPaise: refund.amount_paise,
          },
        },
        now,
      );
      return true;
    });
  }

  async listForApplicant(applicantId: string): Promise<RefundView[]> {
    const result = await this.deps.pool.query<RefundRow>(
      `SELECT * FROM refunds WHERE applicant_id = $1 ORDER BY created_at`,
      [applicantId],
    );
    return result.rows.map(toView);
  }

  async list(status: string | null, limit: number): Promise<RefundView[]> {
    const result = await this.deps.pool.query<RefundRow>(
      `SELECT * FROM refunds WHERE ($1::text IS NULL OR status = $1) ORDER BY created_at LIMIT $2`,
      [status, limit],
    );
    return result.rows.map(toView);
  }

  async audit(): Promise<RefundAudit> {
    const pool: Pool = this.deps.pool;
    const notUpheld = await pool.query<{ objection_id: string }>(
      `SELECT r.objection_id FROM refunds r
       LEFT JOIN objections o ON o.id = r.objection_id
       WHERE o.id IS NULL OR o.status <> 'UPHELD'`,
    );
    const missing = await pool.query<{ id: string }>(
      `SELECT o.id FROM objections o
       WHERE o.status = 'UPHELD'
         AND EXISTS (SELECT 1 FROM payments p
                     WHERE p.objection_id = o.id AND p.purpose = 'OBJECTION_FEE' AND p.status = 'SUCCEEDED')
         AND NOT EXISTS (SELECT 1 FROM refunds r WHERE r.objection_id = o.id)`,
    );
    const amount = await pool.query<{ objection_id: string }>(
      `SELECT r.objection_id FROM refunds r JOIN payments p ON p.id = r.payment_id
       WHERE r.amount_paise <> p.amount_paise`,
    );
    const unpaid = await pool.query<{ objection_id: string }>(
      `SELECT r.objection_id FROM refunds r JOIN payments p ON p.id = r.payment_id
       WHERE r.status = 'SUCCEEDED' AND p.status <> 'SUCCEEDED'`,
    );
    const duplicateEvents = await pool.query<{ aggregate_id: string }>(
      `SELECT aggregate_id FROM outbox WHERE type = 'RefundIssued'
       GROUP BY aggregate_id HAVING count(*) > 1`,
    );
    const noEvent = await pool.query<{ objection_id: string }>(
      `SELECT r.objection_id FROM refunds r
       WHERE r.status = 'SUCCEEDED'
         AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.type = 'RefundIssued' AND o.aggregate_id = r.objection_id)`,
    );
    const result = {
      refundsForObjectionsNotUpheld: notUpheld.rows.map((r) => r.objection_id),
      upheldWithPaidFeeButNoRefund: missing.rows.map((r) => r.id),
      refundAmountNotEqualToFee: amount.rows.map((r) => r.objection_id),
      succeededRefundsWithoutSucceededPayment: unpaid.rows.map((r) => r.objection_id),
      objectionsWithMoreThanOneRefundIssuedEvent: duplicateEvents.rows.map((r) => r.aggregate_id),
      refundsWithoutIssuedEvent: noEvent.rows.map((r) => r.objection_id),
    };
    return { ok: Object.values(result).every((list) => list.length === 0), ...result };
  }
}

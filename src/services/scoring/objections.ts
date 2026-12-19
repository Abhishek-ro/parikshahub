import { z } from 'zod';
import type { Clock } from '../../common/clock.js';
import { tx, type Pool } from '../../common/db.js';
import { envelopeSchema, type EventEnvelope } from '../../common/events.js';
import { HttpError } from '../../common/http.js';
import { processOnce } from '../../common/inbox.js';
import type { Logger } from '../../common/logger.js';
import { addEvent } from '../../common/outbox.js';
import { PRODUCER } from './marking.js';

export const raiseSchema = z.object({
  questionNo: z.number().int().min(1).max(500),
  claimedAnswer: z.enum(['A', 'B', 'C', 'D']).optional(),
  reason: z.string().min(5).max(1000),
});

export const rulingSchema = z.object({
  decision: z.enum(['UPHOLD', 'REJECT']),
  note: z.string().min(3).max(1000),
  keyVersion: z.number().int().min(1).optional(),
});

export type RaiseInput = z.infer<typeof raiseSchema>;
export type RulingInput = z.infer<typeof rulingSchema>;

const feePaidSchema = z.object({
  applicantId: z.uuid(),
  objectionId: z.uuid(),
  paymentId: z.uuid(),
  amountPaise: z.number().int().positive(),
});

interface ObjectionRow {
  id: string;
  applicant_id: string;
  roll_no: string;
  shift: number;
  question_no: number;
  claimed_answer: string | null;
  reason: string;
  status: string;
  fee_payment_id: string | null;
  fee_paise: number | null;
  key_version: number | null;
  raised_at: Date;
  paid_at: Date | null;
  ruled_at: Date | null;
  ruled_by: string | null;
  ruling_note: string | null;
}

export interface ObjectionView {
  id: string;
  rollNo: string;
  shift: number;
  questionNo: number;
  claimedAnswer: string | null;
  reason: string;
  status: string;
  feePaise: number | null;
  keyVersion: number | null;
  raisedAt: string;
  paidAt: string | null;
  ruledAt: string | null;
  ruledBy: string | null;
  rulingNote: string | null;
}

export interface ObjectionAudit {
  ok: boolean;
  ruledWithoutFee: string[];
  objectionsWithMoreThanOneRulingEvent: string[];
  rulingsWithoutMatchingEvent: string[];
  objectionsWithMoreThanOneRaisedEvent: string[];
  paidAwaitingRuling: number;
}

function toView(row: ObjectionRow): ObjectionView {
  return {
    id: row.id,
    rollNo: row.roll_no,
    shift: row.shift,
    questionNo: row.question_no,
    claimedAnswer: row.claimed_answer,
    reason: row.reason,
    status: row.status,
    feePaise: row.fee_paise,
    keyVersion: row.key_version,
    raisedAt: row.raised_at.toISOString(),
    paidAt: row.paid_at ? row.paid_at.toISOString() : null,
    ruledAt: row.ruled_at ? row.ruled_at.toISOString() : null,
    ruledBy: row.ruled_by,
    rulingNote: row.ruling_note,
  };
}

export class ObjectionService {
  constructor(private readonly deps: { pool: Pool; clock: Clock; logger: Logger }) {}

  async raise(applicantId: string, input: RaiseInput): Promise<{ created: boolean; objection: ObjectionView }> {
    const { pool, clock } = this.deps;
    return tx(pool, async (client) => {
      const candidate = await client.query<{ roll_no: string; shift: number }>(
        `SELECT roll_no, shift FROM candidates WHERE applicant_id = $1 ORDER BY card_version DESC LIMIT 1`,
        [applicantId],
      );
      const person = candidate.rows[0];
      if (!person) {
        throw new HttpError(404, 'no roll number found for this applicant', 'no_candidate');
      }
      const key = await client.query<{ question_count: number }>(
        `SELECT question_count FROM key_shifts WHERE shift = $1 ORDER BY version DESC LIMIT 1`,
        [person.shift],
      );
      const questions = key.rows[0]?.question_count;
      if (questions === undefined) {
        throw new HttpError(409, 'the answer key for this shift is not published yet', 'no_key');
      }
      if (input.questionNo > questions) {
        throw new HttpError(422, `this shift has only ${questions} questions`, 'bad_question');
      }
      const now = clock.now();
      const inserted = await client.query<ObjectionRow>(
        `INSERT INTO objections
           (applicant_id, roll_no, shift, question_no, claimed_answer, reason, raised_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (roll_no, question_no) DO NOTHING
         RETURNING *`,
        [applicantId, person.roll_no, person.shift, input.questionNo, input.claimedAnswer ?? null, input.reason, now],
      );
      const created = inserted.rows[0];
      if (created) {
        await addEvent(
          client,
          PRODUCER,
          {
            type: 'ObjectionRaised',
            aggregateId: created.id,
            payload: {
              objectionId: created.id,
              applicantId,
              rollNo: created.roll_no,
              shift: created.shift,
              questionNo: created.question_no,
            },
          },
          now,
        );
        return { created: true, objection: toView(created) };
      }
      const existing = await client.query<ObjectionRow>(
        `SELECT * FROM objections WHERE roll_no = $1 AND question_no = $2`,
        [person.roll_no, input.questionNo],
      );
      const row = existing.rows[0];
      if (!row) {
        throw new Error('objection vanished after a conflict');
      }
      return { created: false, objection: toView(row) };
    });
  }

  async handleRegistrationEvent(raw: EventEnvelope): Promise<boolean> {
    const event = envelopeSchema.parse(raw);
    if (event.type !== 'ObjectionFeePaid') {
      return false;
    }
    const payload = feePaidSchema.parse(event.payload);
    const { pool, clock } = this.deps;
    return processOnce(pool, 'scoring', event, async (client) => {
      const updated = await client.query(
        `UPDATE objections
         SET status = 'PAID', fee_payment_id = $2, fee_paise = $3, paid_at = $4
         WHERE id = $1 AND applicant_id = $5 AND status = 'AWAITING_FEE'`,
        [payload.objectionId, payload.paymentId, payload.amountPaise, clock.now(), payload.applicantId],
      );
      if (updated.rowCount === 1) {
        return;
      }
      const existing = await client.query<{ fee_payment_id: string | null }>(
        `SELECT fee_payment_id FROM objections WHERE id = $1 AND applicant_id = $2`,
        [payload.objectionId, payload.applicantId],
      );
      const row = existing.rows[0];
      if (!row) {
        throw new Error('a fee was paid for an objection that does not exist here');
      }
      if (row.fee_payment_id !== payload.paymentId) {
        throw new Error('a second fee payment arrived for an objection that is already paid');
      }
    });
  }

  async rule(by: string, objectionId: string, input: RulingInput): Promise<{ objection: ObjectionView; replay: boolean }> {
    const { pool, clock } = this.deps;
    if (input.keyVersion !== undefined && input.decision === 'REJECT') {
      throw new HttpError(422, 'a key version can only be linked to an upheld objection', 'bad_ruling');
    }
    return tx(pool, async (client) => {
      const found = await client.query<ObjectionRow>(`SELECT * FROM objections WHERE id = $1 FOR UPDATE`, [objectionId]);
      const row = found.rows[0];
      if (!row) {
        throw new HttpError(404, 'objection not found', 'not_found');
      }
      const target = input.decision === 'UPHOLD' ? 'UPHELD' : 'REJECTED';
      if (row.status === 'UPHELD' || row.status === 'REJECTED') {
        if (row.status === target) {
          return { objection: toView(row), replay: true };
        }
        throw new HttpError(409, `this objection was already ${row.status.toLowerCase()}`, 'already_ruled');
      }
      if (row.status !== 'PAID') {
        throw new HttpError(409, 'the objection fee has not been paid yet', 'fee_unpaid');
      }
      if (input.keyVersion !== undefined) {
        const key = await client.query(`SELECT 1 FROM key_versions WHERE version = $1`, [input.keyVersion]);
        if (key.rowCount === 0) {
          throw new HttpError(422, 'that key version does not exist', 'bad_key_version');
        }
      }
      const now = clock.now();
      const updated = await client.query<ObjectionRow>(
        `UPDATE objections
         SET status = $2, ruled_at = $3, ruled_by = $4, ruling_note = $5, key_version = $6
         WHERE id = $1 AND status = 'PAID'
         RETURNING *`,
        [objectionId, target, now, by, input.note, input.keyVersion ?? null],
      );
      const ruled = updated.rows[0];
      if (!ruled) {
        throw new HttpError(409, 'the objection changed while it was being ruled on', 'conflict');
      }
      await addEvent(
        client,
        PRODUCER,
        {
          type: target === 'UPHELD' ? 'ObjectionUpheld' : 'ObjectionRejected',
          aggregateId: ruled.id,
          payload: {
            objectionId: ruled.id,
            applicantId: ruled.applicant_id,
            rollNo: ruled.roll_no,
            shift: ruled.shift,
            questionNo: ruled.question_no,
            paymentId: ruled.fee_payment_id,
            amountPaise: ruled.fee_paise,
            keyVersion: ruled.key_version,
          },
        },
        now,
      );
      return { objection: toView(ruled), replay: false };
    });
  }

  async listForApplicant(applicantId: string): Promise<ObjectionView[]> {
    const result = await this.deps.pool.query<ObjectionRow>(
      `SELECT * FROM objections WHERE applicant_id = $1 ORDER BY raised_at`,
      [applicantId],
    );
    return result.rows.map(toView);
  }

  async list(status: string | null, limit: number): Promise<ObjectionView[]> {
    const result = await this.deps.pool.query<ObjectionRow>(
      `SELECT * FROM objections WHERE ($1::text IS NULL OR status = $1) ORDER BY raised_at LIMIT $2`,
      [status, limit],
    );
    return result.rows.map(toView);
  }

  async audit(): Promise<ObjectionAudit> {
    const { pool } = this.deps;
    const ruledWithoutFee = await pool.query<{ id: string }>(
      `SELECT id FROM objections WHERE status IN ('UPHELD', 'REJECTED') AND fee_payment_id IS NULL`,
    );
    const manyRulings = await pool.query<{ aggregate_id: string }>(
      `SELECT aggregate_id FROM outbox WHERE type IN ('ObjectionUpheld', 'ObjectionRejected')
       GROUP BY aggregate_id HAVING count(*) > 1`,
    );
    const mismatched = await pool.query<{ id: string }>(
      `SELECT o.id FROM objections o
       WHERE o.status IN ('UPHELD', 'REJECTED')
         AND (SELECT count(*) FROM outbox e
              WHERE e.aggregate_id = o.id::text
                AND e.type = CASE o.status WHEN 'UPHELD' THEN 'ObjectionUpheld' ELSE 'ObjectionRejected' END) <> 1`,
    );
    const manyRaised = await pool.query<{ aggregate_id: string }>(
      `SELECT aggregate_id FROM outbox WHERE type = 'ObjectionRaised'
       GROUP BY aggregate_id HAVING count(*) > 1`,
    );
    const waiting = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM objections WHERE status = 'PAID'`);
    const lists = {
      ruledWithoutFee: ruledWithoutFee.rows.map((r) => r.id),
      objectionsWithMoreThanOneRulingEvent: manyRulings.rows.map((r) => r.aggregate_id),
      rulingsWithoutMatchingEvent: mismatched.rows.map((r) => r.id),
      objectionsWithMoreThanOneRaisedEvent: manyRaised.rows.map((r) => r.aggregate_id),
    };
    return {
      ok: Object.values(lists).every((list) => list.length === 0),
      ...lists,
      paidAwaitingRuling: waiting.rows[0]?.n ?? 0,
    };
  }
}

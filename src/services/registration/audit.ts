import type { Pool } from '../../common/db.js';

export interface FeeAudit {
  ok: boolean;
  applicantsWithMoreThanOneLivePayment: string[];
  applicantsWithMoreThanOneSuccess: string[];
  completeWithoutFee: string[];
  applicantsWithDuplicateFeePaidEvents: string[];
}

export async function feeAudit(pool: Pool): Promise<FeeAudit> {
  const live = await pool.query<{ applicant_id: string }>(
    `SELECT applicant_id FROM payments
     WHERE purpose = 'EXAM_FEE' AND status IN ('PENDING', 'SUCCEEDED', 'DISPUTED')
     GROUP BY applicant_id HAVING count(*) > 1`,
  );
  const succeeded = await pool.query<{ applicant_id: string }>(
    `SELECT applicant_id FROM payments
     WHERE purpose = 'EXAM_FEE' AND status = 'SUCCEEDED'
     GROUP BY applicant_id HAVING count(*) > 1`,
  );
  const completeWithoutFee = await pool.query<{ id: string }>(
    `SELECT a.id FROM applicants a
     WHERE a.status = 'COMPLETE' AND NOT a.waiver_eligible
       AND NOT EXISTS (
         SELECT 1 FROM payments p
         WHERE p.applicant_id = a.id AND p.purpose = 'EXAM_FEE' AND p.status = 'SUCCEEDED')`,
  );
  const duplicateEvents = await pool.query<{ aggregate_id: string }>(
    `SELECT aggregate_id FROM outbox WHERE type = 'FeePaid'
     GROUP BY aggregate_id HAVING count(*) > 1`,
  );
  const result = {
    applicantsWithMoreThanOneLivePayment: live.rows.map((r) => r.applicant_id),
    applicantsWithMoreThanOneSuccess: succeeded.rows.map((r) => r.applicant_id),
    completeWithoutFee: completeWithoutFee.rows.map((r) => r.id),
    applicantsWithDuplicateFeePaidEvents: duplicateEvents.rows.map((r) => r.aggregate_id),
  };
  return { ok: Object.values(result).every((list) => list.length === 0), ...result };
}

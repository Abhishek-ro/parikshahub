import { z } from 'zod';
import type { Clock } from '../../common/clock.js';
import { tx, type Pool } from '../../common/db.js';
import type { Logger } from '../../common/logger.js';
import { addEvents } from '../../common/outbox.js';
import { PRODUCER } from './service.js';

const ref = z.string().regex(/^[A-Za-z0-9._-]{1,100}$/);

export const attendanceBatchSchema = z.object({
  batchId: ref,
  records: z
    .array(
      z.object({
        recordId: ref,
        rollNo: z.string().regex(/^PH26\d{7}$/),
        centreId: ref,
        scannedAt: z.iso.datetime({ offset: true }),
        status: z.enum(['PRESENT', 'ABSENT']).default('PRESENT'),
      }),
    )
    .min(1)
    .max(2000),
});

export type AttendanceBatch = z.infer<typeof attendanceBatchSchema>;

export type AttendanceOutcome = 'RECORDED' | 'DUPLICATE' | 'CONFLICT';
export type AttendanceFlag = 'UNKNOWN_ROLL' | 'NO_SEAT' | 'WRONG_CENTRE';

export interface AttendanceNote {
  recordId: string;
  outcome: AttendanceOutcome;
  flag: AttendanceFlag | null;
  late: boolean;
}

export interface AttendanceReceipt {
  batchId: string;
  received: number;
  recorded: number;
  duplicates: number;
  conflicts: number;
  flagged: number;
  late: number;
  notes: AttendanceNote[];
}

interface SeatRow {
  roll_no: string;
  applicant_id: string;
  centre_id: string | null;
  shift: number | null;
}

const NOTE_LIMIT = 200;

export class AttendanceService {
  constructor(
    private readonly deps: { pool: Pool; clock: Clock; logger: Logger; lateAfterMs: number },
  ) {}

  async ingest(hubId: string, input: AttendanceBatch): Promise<AttendanceReceipt> {
    const { pool, clock, lateAfterMs } = this.deps;
    const now = clock.now();
    const seen = new Map<string, AttendanceBatch['records'][number]>();
    const duplicatesInBatch: AttendanceNote[] = [];
    for (const r of input.records) {
      const earlier = seen.get(r.recordId);
      if (!earlier) {
        seen.set(r.recordId, r);
      } else {
        const same =
          earlier.rollNo === r.rollNo &&
          Date.parse(earlier.scannedAt) === Date.parse(r.scannedAt) &&
          earlier.status === r.status;
        duplicatesInBatch.push({ recordId: r.recordId, outcome: same ? 'DUPLICATE' : 'CONFLICT', flag: null, late: false });
      }
    }
    const records = [...seen.values()];

    return tx(pool, async (client) => {
      const numbers = records.map((r) => Number(r.rollNo.slice(4)));
      const seats = await client.query<SeatRow>(
        `SELECT 'PH26' || lpad(r.roll_no::text, 7, '0') AS roll_no, r.applicant_id,
                s.centre_id, s.shift
         FROM roll_numbers r
         LEFT JOIN seat_assignments sa ON sa.applicant_id = r.applicant_id
         LEFT JOIN slots s ON s.id = sa.slot_id
         WHERE r.roll_no = ANY($1::bigint[])`,
        [numbers],
      );
      const seatOf = new Map(seats.rows.map((s) => [s.roll_no, s]));

      const rows = records.map((r) => {
        const seat = seatOf.get(r.rollNo);
        let flag: AttendanceFlag | null = null;
        if (!seat) {
          flag = 'UNKNOWN_ROLL';
        } else if (seat.centre_id === null) {
          flag = 'NO_SEAT';
        } else if (seat.centre_id !== r.centreId) {
          flag = 'WRONG_CENTRE';
        }
        const scanned = new Date(r.scannedAt);
        return {
          r,
          seat,
          flag,
          late: now.getTime() - scanned.getTime() > lateAfterMs,
        };
      });

      const inserted = await client.query<{ record_id: string }>(
        `INSERT INTO attendance_records
           (record_id, hub_id, batch_id, roll_no, applicant_id, centre_id, seat_centre_id, shift,
            scanned_at, received_at, late, flag, status)
         SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::uuid[], $6::text[], $7::text[],
                              $8::int[], $9::timestamptz[], $10::timestamptz[], $11::boolean[], $12::text[], $13::text[])
         ON CONFLICT (record_id) DO NOTHING
         RETURNING record_id`,
        [
          rows.map((x) => x.r.recordId),
          rows.map(() => hubId),
          rows.map(() => input.batchId),
          rows.map((x) => x.r.rollNo),
          rows.map((x) => x.seat?.applicant_id ?? null),
          rows.map((x) => x.r.centreId),
          rows.map((x) => x.seat?.centre_id ?? null),
          rows.map((x) => x.seat?.shift ?? null),
          rows.map((x) => x.r.scannedAt),
          rows.map(() => now.toISOString()),
          rows.map((x) => x.late),
          rows.map((x) => x.flag),
          rows.map((x) => x.r.status),
        ],
      );
      const stored = new Set(inserted.rows.map((x) => x.record_id));

      const notStored = rows.filter((x) => !stored.has(x.r.recordId));
      const existing =
        notStored.length === 0
          ? []
          : (
              await client.query<{ record_id: string; roll_no: string; scanned_at: Date; status: string }>(
                `SELECT record_id, roll_no, scanned_at, status FROM attendance_records WHERE record_id = ANY($1::text[])`,
                [notStored.map((x) => x.r.recordId)],
              )
            ).rows;
      const existingOf = new Map(existing.map((e) => [e.record_id, e]));

      const notes: AttendanceNote[] = [...duplicatesInBatch];
      let recorded = 0;
      let duplicates = duplicatesInBatch.filter((n) => n.outcome === 'DUPLICATE').length;
      let conflicts = duplicatesInBatch.filter((n) => n.outcome === 'CONFLICT').length;
      let flagged = 0;
      let late = 0;
      const events = [];
      for (const x of rows) {
        if (stored.has(x.r.recordId)) {
          recorded += 1;
          if (x.flag) {
            flagged += 1;
          }
          if (x.late) {
            late += 1;
          }
          if (x.flag || x.late) {
            notes.push({ recordId: x.r.recordId, outcome: 'RECORDED', flag: x.flag, late: x.late });
          }
          events.push({
            type: 'AttendanceRecorded',
            aggregateId: x.r.rollNo,
            payload: {
              recordId: x.r.recordId,
              rollNo: x.r.rollNo,
              applicantId: x.seat?.applicant_id ?? null,
              centreId: x.r.centreId,
              seatCentreId: x.seat?.centre_id ?? null,
              shift: x.seat?.shift ?? null,
              scannedAt: new Date(x.r.scannedAt).toISOString(),
              receivedAt: now.toISOString(),
              late: x.late,
              flag: x.flag,
              status: x.r.status,
              hubId,
            },
          });
          continue;
        }
        const old = existingOf.get(x.r.recordId);
        const same =
          old !== undefined &&
          old.roll_no === x.r.rollNo &&
          old.scanned_at.getTime() === Date.parse(x.r.scannedAt) &&
          old.status === x.r.status;
        if (same) {
          duplicates += 1;
          notes.push({ recordId: x.r.recordId, outcome: 'DUPLICATE', flag: null, late: false });
        } else {
          conflicts += 1;
          notes.push({ recordId: x.r.recordId, outcome: 'CONFLICT', flag: null, late: false });
        }
      }
      if (events.length > 0) {
        await addEvents(client, PRODUCER, events, now);
      }
      return {
        batchId: input.batchId,
        received: input.records.length,
        recorded,
        duplicates,
        conflicts,
        flagged,
        late,
        notes: notes.slice(0, NOTE_LIMIT),
      };
    });
  }

  async summary() {
    const { pool } = this.deps;
    const perSlot = await pool.query<{
      centre_id: string;
      shift: number;
      allocated: number;
      present: number;
      marked_absent: number;
    }>(
      `SELECT s.centre_id, s.shift,
              count(sa.applicant_id)::int AS allocated,
              count(sa.applicant_id) FILTER (
                WHERE EXISTS (
                  SELECT 1 FROM attendance_records ar WHERE ar.applicant_id = sa.applicant_id AND ar.status = 'PRESENT'
                )
              )::int AS present,
              count(sa.applicant_id) FILTER (
                WHERE EXISTS (
                  SELECT 1 FROM attendance_records ar WHERE ar.applicant_id = sa.applicant_id AND ar.status = 'ABSENT'
                ) AND NOT EXISTS (
                  SELECT 1 FROM attendance_records ar WHERE ar.applicant_id = sa.applicant_id AND ar.status = 'PRESENT'
                )
              )::int AS marked_absent
       FROM slots s LEFT JOIN seat_assignments sa ON sa.slot_id = s.id
       GROUP BY s.centre_id, s.shift
       ORDER BY s.centre_id, s.shift`,
    );
    const totals = await pool.query<{ records: number; rolls: number; late: number; flagged: number; hubs: number }>(
      `SELECT count(*)::int AS records, count(DISTINCT roll_no)::int AS rolls,
              count(*) FILTER (WHERE late)::int AS late,
              count(*) FILTER (WHERE flag IS NOT NULL)::int AS flagged,
              count(DISTINCT hub_id)::int AS hubs
       FROM attendance_records`,
    );
    const slots = perSlot.rows.map((r) => ({
      centreId: r.centre_id,
      shift: r.shift,
      allocated: r.allocated,
      present: r.present,
      markedAbsent: r.marked_absent,
      absent: r.allocated - r.present,
    }));
    const t = totals.rows[0];
    return {
      records: t?.records ?? 0,
      candidatesSeen: t?.rolls ?? 0,
      lateRecords: t?.late ?? 0,
      flaggedRecords: t?.flagged ?? 0,
      hubs: t?.hubs ?? 0,
      allocated: slots.reduce((sum, s) => sum + s.allocated, 0),
      present: slots.reduce((sum, s) => sum + s.present, 0),
      markedAbsent: slots.reduce((sum, s) => sum + s.markedAbsent, 0),
      absent: slots.reduce((sum, s) => sum + s.absent, 0),
      slots,
    };
  }

  async conflicts(limit: number) {
    const { pool } = this.deps;
    const flagged = await pool.query(
      `SELECT record_id AS "recordId", roll_no AS "rollNo", flag, centre_id AS "claimedCentre",
              seat_centre_id AS "seatCentre", hub_id AS "hubId", scanned_at AS "scannedAt", received_at AS "receivedAt", late
       FROM attendance_records WHERE flag IS NOT NULL
       ORDER BY received_at DESC, record_id LIMIT $1`,
      [limit],
    );
    const many = await pool.query(
      `SELECT roll_no AS "rollNo", array_agg(DISTINCT centre_id ORDER BY centre_id) AS centres, count(*)::int AS records
       FROM attendance_records GROUP BY roll_no HAVING count(DISTINCT centre_id) > 1
       ORDER BY roll_no LIMIT $1`,
      [limit],
    );
    const both = await pool.query(
      `SELECT roll_no AS "rollNo"
       FROM attendance_records GROUP BY roll_no
       HAVING count(*) FILTER (WHERE status = 'PRESENT') > 0 AND count(*) FILTER (WHERE status = 'ABSENT') > 0
       ORDER BY roll_no LIMIT $1`,
      [limit],
    );
    return { flagged: flagged.rows, atMoreThanOneCentre: many.rows, markedPresentAndAbsent: both.rows };
  }

  async audit() {
    const { pool } = this.deps;
    const noApplicant = await pool.query<{ record_id: string }>(
      `SELECT record_id FROM attendance_records
       WHERE (applicant_id IS NULL AND flag IS DISTINCT FROM 'UNKNOWN_ROLL')
          OR (applicant_id IS NOT NULL AND flag = 'UNKNOWN_ROLL') LIMIT 20`,
    );
    const unflaggedMismatch = await pool.query<{ record_id: string }>(
      `SELECT record_id FROM attendance_records
       WHERE flag IS NULL AND (seat_centre_id IS NULL OR seat_centre_id <> centre_id) LIMIT 20`,
    );
    const total = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM attendance_records`);
    const result = {
      ok: false,
      records: total.rows[0]?.n ?? 0,
      recordsWithWrongApplicantFlag: noApplicant.rows.map((r) => r.record_id),
      cleanRecordsNotAtTheirSeat: unflaggedMismatch.rows.map((r) => r.record_id),
    };
    result.ok = result.recordsWithWrongApplicantFlag.length === 0 && result.cleanRecordsNotAtTheirSeat.length === 0;
    return result;
  }
}


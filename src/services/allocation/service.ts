import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Clock } from '../../common/clock.js';
import { tx, type Client, type Pool } from '../../common/db.js';
import { envelopeSchema, type EventEnvelope, type NewEvent } from '../../common/events.js';
import { HttpError } from '../../common/http.js';
import { processOnce } from '../../common/inbox.js';
import type { Logger } from '../../common/logger.js';
import { addEvents } from '../../common/outbox.js';
import {
  allocate,
  inputHash,
  type CandidateInput,
  type SlotInput,
} from './algorithm.js';

export const PRODUCER = 'allocation';
const RUN_LOCK = 7001;
const CHUNK = 10000;

export const applicationCompletedSchema = z.object({
  applicantId: z.uuid(),
  fullName: z.string(),
  dateOfBirth: z.string(),
  districtPreferences: z.tuple([z.string(), z.string(), z.string()]),
  needsGroundFloor: z.boolean(),
  needsScribe: z.boolean(),
  appliedAt: z.string().nullable(),
});

export const centreSchema = z.object({
  name: z.string().min(1),
  district: z.string().min(1),
  slots: z
    .array(
      z
        .object({
          shift: z.number().int().min(1),
          seats: z.number().int().min(0),
          groundFloorSeats: z.number().int().min(0).default(0),
          scribeSeats: z.number().int().min(0).default(0),
        })
        .refine((s) => s.groundFloorSeats <= s.seats && s.scribeSeats <= s.seats, {
          message: 'ground floor and scribe seats must be part of the total seats',
        }),
    )
    .min(1),
});

export type CentreInput = z.infer<typeof centreSchema>;

export interface RunSummary {
  runId: string;
  seq: number;
  kind: string;
  centreId: string | null;
  scope: number;
  assigned: number;
  unallocated: number;
  inputHash: string;
}

interface PendingRow {
  id: string;
  pref_1: string;
  pref_2: string;
  pref_3: string;
  needs_ground_floor: boolean;
  needs_scribe: boolean;
  applied_at: Date;
}

interface SlotRow {
  id: number;
  centre_id: string;
  district: string;
  shift: number;
  seats: number;
  ground_floor_seats: number;
  scribe_seats: number;
  allocated: number;
  allocated_ground_floor: number;
  allocated_scribe: number;
}

export interface SeatView {
  status: 'ALLOCATED' | 'UNALLOCATED' | 'PENDING';
  centreId?: string;
  centreName?: string;
  district?: string;
  shift?: number;
  prefRank?: number;
  outsidePreference?: boolean;
}

export interface AllocationAudit {
  ok: boolean;
  slotsOverCapacity: number[];
  slotCountersOutOfSync: number[];
  seatsInCancelledCentres: string[];
  applicantsBothSeatedAndUnallocated: string[];
  specialNeedsOverLimit: number[];
  pendingApplicants: number;
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

function toCandidate(row: PendingRow): CandidateInput {
  return {
    id: row.id,
    prefs: [row.pref_1, row.pref_2, row.pref_3],
    needsGroundFloor: row.needs_ground_floor,
    needsScribe: row.needs_scribe,
    appliedAtMs: row.applied_at.getTime(),
  };
}

function toSlot(row: SlotRow): SlotInput {
  const freeSeats = Math.max(0, row.seats - row.allocated);
  return {
    id: row.id,
    centreId: row.centre_id,
    district: row.district,
    shift: row.shift,
    freeSeats,
    freeGroundFloor: Math.min(Math.max(0, row.ground_floor_seats - row.allocated_ground_floor), freeSeats),
    freeScribe: Math.min(Math.max(0, row.scribe_seats - row.allocated_scribe), freeSeats),
  };
}

export class AllocationService {
  constructor(
    private readonly deps: { pool: Pool; clock: Clock; logger: Logger },
  ) {}

  async handleRegistrationEvent(raw: EventEnvelope): Promise<boolean> {
    const event = envelopeSchema.parse(raw);
    if (event.type !== 'ApplicationCompleted') {
      return false;
    }
    const payload = applicationCompletedSchema.parse(event.payload);
    return processOnce(this.deps.pool, 'allocation', event, async (client) => {
      const appliedAt = payload.appliedAt ?? event.occurredAt;
      await client.query(
        `INSERT INTO applicants
           (id, full_name, date_of_birth, pref_1, pref_2, pref_3, needs_ground_floor, needs_scribe, applied_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (id) DO NOTHING`,
        [
          payload.applicantId,
          payload.fullName,
          payload.dateOfBirth,
          payload.districtPreferences[0],
          payload.districtPreferences[1],
          payload.districtPreferences[2],
          payload.needsGroundFloor,
          payload.needsScribe,
          appliedAt,
        ],
      );
    });
  }

  async upsertCentre(id: string, input: CentreInput): Promise<void> {
    const { pool } = this.deps;
    try {
      await tx(pool, async (client) => {
        const existing = await client.query<{ status: string; district: string }>(
          `SELECT status, district FROM centres WHERE id = $1 FOR UPDATE`,
          [id],
        );
        const row = existing.rows[0];
        if (row && row.status !== 'ACTIVE') {
          throw new HttpError(409, 'centre is cancelled', 'centre_cancelled');
        }
        if (row && row.district !== input.district) {
          const seated = await client.query(
            `SELECT 1 FROM seat_assignments sa JOIN slots s ON s.id = sa.slot_id
             WHERE s.centre_id = $1 LIMIT 1`,
            [id],
          );
          if (seated.rowCount) {
            throw new HttpError(409, 'cannot change district of a centre with seated candidates', 'district_locked');
          }
        }
        await client.query(
          `INSERT INTO centres (id, name, district) VALUES ($1, $2, $3)
           ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, district = EXCLUDED.district`,
          [id, input.name, input.district],
        );
        for (const slot of input.slots) {
          await client.query(
            `INSERT INTO slots (centre_id, shift, seats, ground_floor_seats, scribe_seats)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (centre_id, shift) DO UPDATE
             SET seats = EXCLUDED.seats,
                 ground_floor_seats = EXCLUDED.ground_floor_seats,
                 scribe_seats = EXCLUDED.scribe_seats`,
            [id, slot.shift, slot.seats, slot.groundFloorSeats, slot.scribeSeats],
          );
        }
      });
    } catch (err) {
      if ((err as { code?: string }).code === '23514') {
        throw new HttpError(409, 'capacity cannot go below seats already allocated', 'below_allocated');
      }
      throw err;
    }
  }

  async runFull(): Promise<RunSummary> {
    return tx(this.deps.pool, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1)', [RUN_LOCK]);
      const pending = await client.query<PendingRow>(
        `SELECT a.id, a.pref_1, a.pref_2, a.pref_3, a.needs_ground_floor, a.needs_scribe, a.applied_at
         FROM applicants a
         WHERE NOT EXISTS (SELECT 1 FROM seat_assignments s WHERE s.applicant_id = a.id)`,
      );
      await client.query('DELETE FROM unallocated');
      return this.execute(client, 'FULL', null, pending.rows.map(toCandidate), new Map());
    });
  }

  async cancelCentre(centreId: string): Promise<RunSummary & { affected: string[] }> {
    return tx(this.deps.pool, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1)', [RUN_LOCK]);
      const cancelled = await client.query(
        `UPDATE centres SET status = 'CANCELLED' WHERE id = $1 AND status = 'ACTIVE' RETURNING id`,
        [centreId],
      );
      if (cancelled.rowCount === 0) {
        const exists = await client.query(`SELECT status FROM centres WHERE id = $1`, [centreId]);
        if (exists.rowCount === 0) {
          throw new HttpError(404, 'centre not found', 'not_found');
        }
        throw new HttpError(409, 'centre already cancelled', 'centre_cancelled');
      }
      const removed = await client.query<{ applicant_id: string }>(
        `DELETE FROM seat_assignments
         WHERE slot_id IN (SELECT id FROM slots WHERE centre_id = $1)
         RETURNING applicant_id`,
        [centreId],
      );
      await client.query(
        `UPDATE slots SET allocated = 0, allocated_ground_floor = 0, allocated_scribe = 0
         WHERE centre_id = $1`,
        [centreId],
      );
      const ids = removed.rows.map((r) => r.applicant_id);
      const pending = await client.query<PendingRow>(
        `SELECT id, pref_1, pref_2, pref_3, needs_ground_floor, needs_scribe, applied_at
         FROM applicants WHERE id = ANY($1::uuid[])`,
        [ids],
      );
      const replaces = new Map(ids.map((id) => [id, centreId]));
      const summary = await this.execute(client, 'CANCELLATION', centreId, pending.rows.map(toCandidate), replaces, [
        { type: 'CentreCancelled', aggregateId: centreId, payload: { centreId, affectedApplicants: ids.length } },
      ]);
      await client.query(
        `UPDATE admit_cards c SET status = 'SUPERSEDED'
         WHERE c.applicant_id = ANY($1::uuid[]) AND c.status IN ('READY', 'PENDING')
           AND NOT EXISTS (SELECT 1 FROM seat_assignments sa WHERE sa.applicant_id = c.applicant_id)`,
        [ids],
      );
      return { ...summary, affected: ids };
    });
  }

  private async execute(
    client: Client,
    kind: 'FULL' | 'CANCELLATION',
    centreId: string | null,
    candidates: CandidateInput[],
    replaces: Map<string, string>,
    extraEvents: NewEvent[] = [],
  ): Promise<RunSummary> {
    const { clock } = this.deps;
    const now = clock.now();
    const slotRows = await client.query<SlotRow>(
      `SELECT s.id, s.centre_id, c.district, s.shift, s.seats, s.ground_floor_seats, s.scribe_seats,
              s.allocated, s.allocated_ground_floor, s.allocated_scribe
       FROM slots s JOIN centres c ON c.id = s.centre_id
       WHERE c.status = 'ACTIVE'
       ORDER BY s.id`,
    );
    const slots = slotRows.rows.map(toSlot);
    const slotInfo = new Map(slotRows.rows.map((r) => [r.id, r]));
    const hash = inputHash(candidates, slots);
    const result = allocate(candidates, slots);

    const runId = randomUUID();
    const inserted = await client.query<{ seq: number }>(
      `INSERT INTO allocation_runs (id, kind, centre_id, status, input_hash, scope, started_at)
       VALUES ($1, $2, $3, 'RUNNING', $4, $5, $6) RETURNING seq`,
      [runId, kind, centreId, hash, candidates.length, now],
    );
    const seq = Number(inserted.rows[0]?.seq ?? 0);

    const needsById = new Map(candidates.map((c) => [c.id, c]));
    const perSlot = new Map<number, { n: number; ground: number; scribe: number }>();
    for (const a of result.assignments) {
      const cand = needsById.get(a.applicantId);
      const acc = perSlot.get(a.slotId) ?? { n: 0, ground: 0, scribe: 0 };
      acc.n += 1;
      if (cand?.needsGroundFloor) {
        acc.ground += 1;
      }
      if (cand?.needsScribe) {
        acc.scribe += 1;
      }
      perSlot.set(a.slotId, acc);
    }

    for (const part of chunks(result.assignments, CHUNK)) {
      await client.query(
        `INSERT INTO seat_assignments (applicant_id, slot_id, run_id, pref_rank)
         SELECT * FROM unnest($1::uuid[], $2::int[], $3::uuid[], $4::smallint[])`,
        [
          part.map((a) => a.applicantId),
          part.map((a) => a.slotId),
          part.map(() => runId),
          part.map((a) => a.prefRank),
        ],
      );
    }
    if (result.unallocated.length > 0) {
      for (const part of chunks(result.unallocated, CHUNK)) {
        await client.query(
          `INSERT INTO unallocated (applicant_id, run_id, reason)
           SELECT x, $2::uuid, 'NO_SEAT_AVAILABLE' FROM unnest($1::uuid[]) AS x`,
          [part, runId],
        );
      }
    }
    if (perSlot.size > 0) {
      const ids = [...perSlot.keys()];
      await client.query(
        `UPDATE slots s
         SET allocated = s.allocated + d.n,
             allocated_ground_floor = s.allocated_ground_floor + d.g,
             allocated_scribe = s.allocated_scribe + d.sc
         FROM unnest($1::int[], $2::int[], $3::int[], $4::int[]) AS d(id, n, g, sc)
         WHERE s.id = d.id`,
        [
          ids,
          ids.map((id) => perSlot.get(id)?.n ?? 0),
          ids.map((id) => perSlot.get(id)?.ground ?? 0),
          ids.map((id) => perSlot.get(id)?.scribe ?? 0),
        ],
      );
    }
    await client.query(
      `UPDATE allocation_runs SET status = 'DONE', assigned = $2, unallocated = $3, finished_at = $4
       WHERE id = $1`,
      [runId, result.assignments.length, result.unallocated.length, now],
    );

    const events: NewEvent[] = [...extraEvents];
    for (const a of result.assignments) {
      const slot = slotInfo.get(a.slotId);
      events.push({
        type: 'SeatAllocated',
        aggregateId: a.applicantId,
        payload: {
          applicantId: a.applicantId,
          runId,
          slotId: a.slotId,
          centreId: slot?.centre_id ?? null,
          district: slot?.district ?? null,
          shift: slot?.shift ?? null,
          prefRank: a.prefRank,
          outsidePreference: a.prefRank === 4,
          replacesCentreId: replaces.get(a.applicantId) ?? null,
        },
      });
    }
    for (const id of result.unallocated) {
      events.push({
        type: 'ApplicantUnallocated',
        aggregateId: id,
        payload: { applicantId: id, runId, reason: 'NO_SEAT_AVAILABLE', replacesCentreId: replaces.get(id) ?? null },
      });
    }
    events.push({
      type: 'AllocationRunCompleted',
      aggregateId: runId,
      payload: {
        runId,
        seq,
        kind,
        centreId,
        scope: candidates.length,
        assigned: result.assignments.length,
        unallocated: result.unallocated.length,
        inputHash: hash,
      },
    });
    await addEvents(client, PRODUCER, events, now);

    return {
      runId,
      seq,
      kind,
      centreId,
      scope: candidates.length,
      assigned: result.assignments.length,
      unallocated: result.unallocated.length,
      inputHash: hash,
    };
  }

  async getSeat(applicantId: string): Promise<SeatView> {
    const { pool } = this.deps;
    const seat = await pool.query<{
      centre_id: string;
      name: string;
      district: string;
      shift: number;
      pref_rank: number;
    }>(
      `SELECT c.id AS centre_id, c.name, c.district, s.shift, sa.pref_rank
       FROM seat_assignments sa
       JOIN slots s ON s.id = sa.slot_id
       JOIN centres c ON c.id = s.centre_id
       WHERE sa.applicant_id = $1`,
      [applicantId],
    );
    const row = seat.rows[0];
    if (row) {
      return {
        status: 'ALLOCATED',
        centreId: row.centre_id,
        centreName: row.name,
        district: row.district,
        shift: row.shift,
        prefRank: row.pref_rank,
        outsidePreference: row.pref_rank === 4,
      };
    }
    const known = await pool.query(`SELECT 1 FROM applicants WHERE id = $1`, [applicantId]);
    if (known.rowCount === 0) {
      throw new HttpError(404, 'applicant not known to allocation', 'not_found');
    }
    const un = await pool.query(`SELECT 1 FROM unallocated WHERE applicant_id = $1`, [applicantId]);
    return { status: un.rowCount ? 'UNALLOCATED' : 'PENDING' };
  }

  async listUnallocated(limit = 100): Promise<{ applicantId: string; reason: string; runId: string }[]> {
    const res = await this.deps.pool.query<{ applicant_id: string; reason: string; run_id: string }>(
      `SELECT applicant_id, reason, run_id FROM unallocated ORDER BY created_at, applicant_id LIMIT $1`,
      [limit],
    );
    return res.rows.map((r) => ({ applicantId: r.applicant_id, reason: r.reason, runId: r.run_id }));
  }

  async listRuns(limit = 50): Promise<Record<string, unknown>[]> {
    const res = await this.deps.pool.query(
      `SELECT id, seq, kind, centre_id, status, scope, assigned, unallocated, input_hash, started_at, finished_at
       FROM allocation_runs ORDER BY seq DESC LIMIT $1`,
      [limit],
    );
    return res.rows;
  }

  async audit(): Promise<AllocationAudit> {
    const { pool } = this.deps;
    const over = await pool.query<{ id: number }>(
      `SELECT id FROM slots WHERE allocated > seats`,
    );
    const actual = await pool.query<{ id: number }>(
      `SELECT s.id FROM slots s
       LEFT JOIN (
         SELECT sa.slot_id,
                count(*) AS n,
                count(*) FILTER (WHERE a.needs_ground_floor) AS g,
                count(*) FILTER (WHERE a.needs_scribe) AS sc
         FROM seat_assignments sa JOIN applicants a ON a.id = sa.applicant_id
         GROUP BY sa.slot_id
       ) x ON x.slot_id = s.id
       WHERE s.allocated <> COALESCE(x.n, 0)
          OR s.allocated_ground_floor <> COALESCE(x.g, 0)
          OR s.allocated_scribe <> COALESCE(x.sc, 0)`,
    );
    const limits = await pool.query<{ id: number }>(
      `SELECT s.id FROM slots s
       JOIN (
         SELECT sa.slot_id,
                count(*) FILTER (WHERE a.needs_ground_floor) AS g,
                count(*) FILTER (WHERE a.needs_scribe) AS sc
         FROM seat_assignments sa JOIN applicants a ON a.id = sa.applicant_id
         GROUP BY sa.slot_id
       ) x ON x.slot_id = s.id
       WHERE x.g > s.ground_floor_seats OR x.sc > s.scribe_seats`,
    );
    const cancelled = await pool.query<{ applicant_id: string }>(
      `SELECT sa.applicant_id FROM seat_assignments sa
       JOIN slots s ON s.id = sa.slot_id
       JOIN centres c ON c.id = s.centre_id
       WHERE c.status <> 'ACTIVE'`,
    );
    const both = await pool.query<{ applicant_id: string }>(
      `SELECT u.applicant_id FROM unallocated u
       JOIN seat_assignments sa ON sa.applicant_id = u.applicant_id`,
    );
    const pending = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM applicants a
       WHERE NOT EXISTS (SELECT 1 FROM seat_assignments sa WHERE sa.applicant_id = a.id)
         AND NOT EXISTS (SELECT 1 FROM unallocated u WHERE u.applicant_id = a.id)`,
    );
    const result = {
      slotsOverCapacity: over.rows.map((r) => r.id),
      slotCountersOutOfSync: actual.rows.map((r) => r.id),
      seatsInCancelledCentres: cancelled.rows.map((r) => r.applicant_id),
      applicantsBothSeatedAndUnallocated: both.rows.map((r) => r.applicant_id),
      specialNeedsOverLimit: limits.rows.map((r) => r.id),
      pendingApplicants: pending.rows[0]?.n ?? 0,
    };
    const { pendingApplicants, ...lists } = result;
    return { ok: Object.values(lists).every((l) => l.length === 0), ...result, pendingApplicants };
  }
}

import { createHash } from 'node:crypto';
import { Queue, Worker } from 'bullmq';
import { z } from 'zod';
import { bullConnection } from '../../common/bull.js';
import type { Clock } from '../../common/clock.js';
import { tx, type Client, type Pool } from '../../common/db.js';
import { envelopeSchema, type EventEnvelope } from '../../common/events.js';
import { HttpError } from '../../common/http.js';
import { processOnce } from '../../common/inbox.js';
import type { Logger } from '../../common/logger.js';
import type { ObjectStore } from '../../common/objectStore.js';
import { addEvent } from '../../common/outbox.js';
import { sleep } from '../../common/util.js';
import type { ScanConfig } from './config.js';
import {
  CorruptSheetError,
  decodeSheet,
  interpretSheet,
  MARKS,
  ROLL_PATTERN,
  type Answer,
} from './sheetFormat.js';

export const PRODUCER = 'scoring';
export const READ_QUEUE = 'scan-read';

export interface ScanQueue {
  queue: Queue;
  close(): Promise<void>;
}

export function createScanQueue(config: ScanConfig, url?: string): ScanQueue {
  const queue = new Queue(READ_QUEUE, { connection: bullConnection(url), prefix: config.queuePrefix });
  return {
    queue,
    async close() {
      await queue.close();
    },
  };
}

export function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

const admitCardIssuedSchema = z.object({
  applicantId: z.uuid(),
  version: z.number().int().min(1),
  rollNo: z.string().regex(ROLL_PATTERN),
  shift: z.number().int().min(1),
});

const attendanceRecordedSchema = z.object({
  rollNo: z.string().regex(ROLL_PATTERN),
  status: z.enum(['PRESENT', 'ABSENT']).default('PRESENT'),
});

export const manualReadingSchema = z.object({
  rollNo: z.string().regex(ROLL_PATTERN),
  answers: z.array(z.enum(MARKS).nullable()).min(1).max(500),
});

export type IngestOutcome =
  | { kind: 'new'; sheetId: string }
  | { kind: 'resend'; sheetId: string }
  | { kind: 'duplicate_content'; sheetId: string };

export interface BatchView {
  batchId: string;
  hubId: string;
  expectedSheets: number | null;
  receivedSheetNos: number[];
  missingSheetNos: number[] | null;
  counts: Record<string, number>;
  complete: boolean;
}

export interface ScanAudit {
  ok: boolean;
  sheets: number;
  receivedEvents: number;
  duplicateReceivedEvents: string[];
  reviewSheetsWithoutOpenItem: string[];
  openItemsOnNonReviewSheets: number[];
  readSheetsOfUnknownRoll: string[];
  readSheetsOfAbsentCandidates: string[];
  quarantinedWithoutAlert: string[];
  stuckReceived: number;
}

interface SheetRow {
  id: string;
  object_key: string;
  attempts: number;
}

type ReviewReason = 'ROLL_UNREADABLE' | 'UNKNOWN_ROLL' | 'SMUDGED_MARKS' | 'CONFLICT' | 'ABSENT_CANDIDATE';

async function lockRoll(client: Client, roll: string): Promise<void> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`attendance:${roll}`]);
}

function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: string }).code === '23505';
}

const SHEET_STATUSES = ['RECEIVED', 'READ', 'REVIEW', 'QUARANTINED', 'REJECTED'];

export class ScanService {
  private processedHere = 0;

  constructor(
    private readonly deps: {
      pool: Pool;
      clock: Clock;
      logger: Logger;
      store: ObjectStore;
      config: ScanConfig;
      queue: ScanQueue;
    },
  ) {}

  async handleAllocationEvent(raw: EventEnvelope): Promise<boolean> {
    const event = envelopeSchema.parse(raw);
    if (event.type === 'AttendanceRecorded') {
      return this.handleAttendance(event);
    }
    if (event.type !== 'AdmitCardIssued') {
      return false;
    }
    const payload = admitCardIssuedSchema.parse(event.payload);
    return processOnce(this.deps.pool, 'scoring', event, async (client) => {
      await client.query(
        `INSERT INTO candidates (roll_no, applicant_id, shift, card_version)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (roll_no) DO UPDATE
           SET shift = EXCLUDED.shift, card_version = EXCLUDED.card_version, updated_at = now()
           WHERE candidates.card_version <= EXCLUDED.card_version`,
        [payload.rollNo, payload.applicantId, payload.shift, payload.version],
      );
    });
  }

  private async handleAttendance(event: EventEnvelope): Promise<boolean> {
    const payload = attendanceRecordedSchema.parse(event.payload);
    const { pool, clock } = this.deps;
    return processOnce(pool, 'scoring', event, async (client) => {
      const now = clock.now();
      await lockRoll(client, payload.rollNo);
      await client.query(
        `INSERT INTO attendance (roll_no, status, source, updated_at) VALUES ($1, $2, 'ATTENDANCE', $3)
         ON CONFLICT (roll_no) DO UPDATE SET status = 'PRESENT', updated_at = EXCLUDED.updated_at
           WHERE EXCLUDED.status = 'PRESENT' AND attendance.status <> 'PRESENT'`,
        [payload.rollNo, payload.status, now],
      );
      const current = await client.query<{ status: string }>(`SELECT status FROM attendance WHERE roll_no = $1`, [
        payload.rollNo,
      ]);
      if (current.rows[0]?.status === 'ABSENT') {
        await this.holdReadSheet(client, now, payload.rollNo);
      }
    });
  }

  private async holdReadSheet(client: Client, now: Date, roll: string): Promise<void> {
    const detail = `roll number ${roll} is marked absent`;
    const held = await client.query<{ id: string }>(
      `UPDATE sheets SET status = 'REVIEW', last_error = $2 WHERE roll_no = $1 AND status = 'READ' RETURNING id`,
      [roll, detail],
    );
    for (const row of held.rows) {
      await client.query(
        `INSERT INTO review_items (sheet_id, reason, detail, created_at) VALUES ($1, 'ABSENT_CANDIDATE', $2, $3)
         ON CONFLICT (sheet_id) DO UPDATE
           SET reason = 'ABSENT_CANDIDATE', detail = EXCLUDED.detail, status = 'OPEN',
               resolved_by = NULL, resolution = NULL, resolved_at = NULL, created_at = EXCLUDED.created_at`,
        [row.id, detail, now],
      );
      await addEvent(
        client,
        PRODUCER,
        { type: 'SheetSentToReview', aggregateId: row.id, payload: { sheetId: row.id, reason: 'ABSENT_CANDIDATE', detail } },
        now,
      );
    }
  }

  private async markPresent(client: Client, now: Date, roll: string): Promise<void> {
    await client.query(
      `INSERT INTO attendance (roll_no, status, source, updated_at) VALUES ($1, 'PRESENT', 'REVIEW', $2)
       ON CONFLICT (roll_no) DO UPDATE SET status = 'PRESENT', source = 'REVIEW', updated_at = EXCLUDED.updated_at`,
      [roll, now],
    );
  }

  async openBatch(
    hubId: string,
    batchRef: string,
    expectedSheets: number | null,
  ): Promise<{ created: boolean; view: BatchView }> {
    const { pool } = this.deps;
    const inserted = await pool.query<{ id: string }>(
      `INSERT INTO scan_batches (hub_id, batch_ref, expected_sheets) VALUES ($1, $2, $3)
       ON CONFLICT (hub_id, batch_ref) DO NOTHING RETURNING id`,
      [hubId, batchRef, expectedSheets],
    );
    const created = inserted.rows.length === 1;
    if (!created && expectedSheets !== null) {
      const existing = await pool.query<{ expected_sheets: number | null }>(
        `SELECT expected_sheets FROM scan_batches WHERE hub_id = $1 AND batch_ref = $2`,
        [hubId, batchRef],
      );
      const known = existing.rows[0]?.expected_sheets ?? null;
      if (known !== null && known !== expectedSheets) {
        throw new HttpError(409, 'batch already opened with a different sheet count', 'batch_conflict');
      }
      if (known === null) {
        await pool.query(
          `UPDATE scan_batches SET expected_sheets = $3
           WHERE hub_id = $1 AND batch_ref = $2 AND expected_sheets IS NULL`,
          [hubId, batchRef, expectedSheets],
        );
      }
    }
    return { created, view: await this.getBatch(hubId, batchRef) };
  }

  async getBatch(hubId: string, batchRef: string): Promise<BatchView> {
    const { pool } = this.deps;
    const batch = await pool.query<{ id: string; expected_sheets: number | null }>(
      `SELECT id, expected_sheets FROM scan_batches WHERE hub_id = $1 AND batch_ref = $2`,
      [hubId, batchRef],
    );
    const row = batch.rows[0];
    if (!row) {
      throw new HttpError(404, 'batch not found', 'batch_not_found');
    }
    const sheets = await pool.query<{ sheet_no: number; status: string }>(
      `SELECT sheet_no, status FROM sheets WHERE batch_id = $1 ORDER BY sheet_no`,
      [row.id],
    );
    const received = sheets.rows.map((s) => s.sheet_no);
    const counts: Record<string, number> = Object.fromEntries(SHEET_STATUSES.map((s) => [s, 0]));
    for (const s of sheets.rows) {
      counts[s.status] = (counts[s.status] ?? 0) + 1;
    }
    let missing: number[] | null = null;
    if (row.expected_sheets !== null) {
      const have = new Set(received);
      missing = [];
      for (let n = 1; n <= row.expected_sheets; n += 1) {
        if (!have.has(n)) {
          missing.push(n);
        }
      }
    }
    return {
      batchId: batchRef,
      hubId,
      expectedSheets: row.expected_sheets,
      receivedSheetNos: received,
      missingSheetNos: missing,
      counts,
      complete: missing !== null && missing.length === 0,
    };
  }

  async ingest(
    hubId: string,
    batchRef: string,
    sheetNo: number,
    body: Buffer,
    claimedHash: string | undefined,
  ): Promise<IngestOutcome> {
    const { pool, store, clock } = this.deps;
    if (body.length === 0) {
      throw new HttpError(422, 'empty upload', 'empty_body');
    }
    const hash = sha256(body);
    if (!claimedHash) {
      throw new HttpError(422, 'x-content-sha256 header is required', 'checksum_required');
    }
    if (claimedHash.toLowerCase() !== hash) {
      throw new HttpError(422, 'checksum does not match the uploaded bytes, send it again', 'checksum_mismatch');
    }
    const batch = await pool.query<{ id: string }>(
      `SELECT id FROM scan_batches WHERE hub_id = $1 AND batch_ref = $2`,
      [hubId, batchRef],
    );
    const batchId = batch.rows[0]?.id;
    if (!batchId) {
      throw new HttpError(404, 'batch not found, open it first', 'batch_not_found');
    }
    const existing = await pool.query<{ id: string; content_hash: string }>(
      `SELECT id, content_hash FROM sheets WHERE batch_id = $1 AND sheet_no = $2`,
      [batchId, sheetNo],
    );
    const known = existing.rows[0];
    if (known) {
      if (known.content_hash === hash) {
        return { kind: 'resend', sheetId: known.id };
      }
      throw new HttpError(409, 'this sheet number already holds different content', 'sheet_conflict');
    }

    const key = `scans/${hash}.sheet`;
    await store.put(key, body, 'application/octet-stream');

    const outcome = await tx(pool, async (client): Promise<IngestOutcome> => {
      const now = clock.now();
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO sheets (batch_id, sheet_no, content_hash, object_key, byte_size, received_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT DO NOTHING RETURNING id`,
        [batchId, sheetNo, hash, key, body.length, now],
      );
      const created = inserted.rows[0];
      if (created) {
        await addEvent(
          client,
          PRODUCER,
          {
            type: 'SheetReceived',
            aggregateId: created.id,
            payload: { sheetId: created.id, hubId, batchId: batchRef, sheetNo, contentHash: hash },
          },
          now,
        );
        return { kind: 'new', sheetId: created.id };
      }
      const same = await client.query<{ id: string; content_hash: string }>(
        `SELECT id, content_hash FROM sheets WHERE batch_id = $1 AND sheet_no = $2`,
        [batchId, sheetNo],
      );
      const samePlace = same.rows[0];
      if (samePlace) {
        if (samePlace.content_hash === hash) {
          return { kind: 'resend', sheetId: samePlace.id };
        }
        throw new HttpError(409, 'this sheet number already holds different content', 'sheet_conflict');
      }
      const first = await client.query<{ id: string }>(`SELECT id FROM sheets WHERE content_hash = $1`, [hash]);
      const firstId = first.rows[0]?.id;
      if (!firstId) {
        throw new Error('sheet insert was skipped but no conflicting row exists');
      }
      await client.query(
        `INSERT INTO sheet_duplicates (batch_id, sheet_no, content_hash, first_sheet_id, seen_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [batchId, sheetNo, hash, firstId, now],
      );
      return { kind: 'duplicate_content', sheetId: firstId };
    });

    if (outcome.kind === 'new') {
      await this.enqueue([outcome.sheetId]);
    }
    return outcome;
  }

  async enqueue(sheetIds: string[]): Promise<void> {
    if (sheetIds.length === 0) {
      return;
    }
    const { queue, config, logger } = this.deps;
    try {
      await queue.queue.addBulk(
        sheetIds.map((id) => ({
          name: 'read',
          data: { sheetId: id },
          opts: {
            jobId: id,
            attempts: config.maxAttempts + 3,
            backoff: { type: 'exponential' as const, delay: config.backoffMs },
            removeOnComplete: true,
            removeOnFail: true,
          },
        })),
      );
    } catch (err) {
      logger.warn({ err }, 'could not enqueue sheet jobs, the sweeper will pick them up');
    }
  }

  async requeueReceived(): Promise<number> {
    const { pool, clock, config } = this.deps;
    const cutoff = new Date(clock.now().getTime() - config.requeueAfterMs);
    const stale = await pool.query<{ id: string }>(
      `SELECT id FROM sheets WHERE status = 'RECEIVED' AND received_at <= $1 ORDER BY received_at LIMIT 2000`,
      [cutoff],
    );
    await this.enqueue(stale.rows.map((r) => r.id));
    return stale.rows.length;
  }

  async processSheet(sheetId: string): Promise<'read' | 'review' | 'quarantined' | 'skipped'> {
    const { pool, store, config } = this.deps;
    const found = await pool.query<SheetRow>(
      `SELECT id, object_key, attempts FROM sheets WHERE id = $1 AND status = 'RECEIVED'`,
      [sheetId],
    );
    const sheet = found.rows[0];
    if (!sheet) {
      return 'skipped';
    }
    if (config.readDelayMs > 0) {
      await sleep(config.readDelayMs);
    }
    let reading;
    try {
      const bytes = await store.get(sheet.object_key);
      if (!bytes) {
        throw new CorruptSheetError('stored scan is missing');
      }
      reading = interpretSheet(decodeSheet(bytes));
    } catch (err) {
      if (!(err instanceof CorruptSheetError)) {
        throw err;
      }
      return this.recordCorrupt(sheet.id, err.message);
    }

    let result: 'read' | 'review' | 'skipped';
    if (reading.kind === 'review') {
      result = await this.sendToReview(sheet.id, reading.reason, reading.detail, null, null);
    } else {
      result = await this.markRead(sheet.id, reading.roll, reading.answers);
    }
    if (result !== 'skipped') {
      this.afterProcessed();
    }
    return result;
  }

  private afterProcessed(): void {
    this.processedHere += 1;
    const limit = this.deps.config.crashAfter;
    if (limit !== null && this.processedHere >= limit) {
      process.kill(process.pid, 'SIGKILL');
    }
  }

  private async recordCorrupt(sheetId: string, message: string): Promise<'quarantined' | 'skipped'> {
    const { pool, clock, config } = this.deps;
    const outcome = await tx(pool, async (client) => {
      const now = clock.now();
      const bumped = await client.query<{ attempts: number }>(
        `UPDATE sheets SET attempts = attempts + 1, last_error = $2
         WHERE id = $1 AND status = 'RECEIVED' RETURNING attempts`,
        [sheetId, message],
      );
      const attempts = bumped.rows[0]?.attempts;
      if (attempts === undefined) {
        return 'skipped' as const;
      }
      if (attempts < config.maxAttempts) {
        return 'retry' as const;
      }
      await client.query(`UPDATE sheets SET status = 'QUARANTINED' WHERE id = $1 AND status = 'RECEIVED'`, [sheetId]);
      await addEvent(
        client,
        PRODUCER,
        {
          type: 'SheetQuarantined',
          aggregateId: sheetId,
          payload: { sheetId, attempts, reason: message },
        },
        now,
      );
      return 'quarantined' as const;
    });
    if (outcome === 'retry') {
      throw new CorruptSheetError(message);
    }
    if (outcome === 'skipped') {
      return 'skipped';
    }
    this.deps.logger.error({ sheetId, reason: message }, 'sheet quarantined after repeated read failures');
    return 'quarantined';
  }

  private async markRead(sheetId: string, roll: string, answers: Answer[]): Promise<'read' | 'review' | 'skipped'> {
    const { pool, clock } = this.deps;
    const candidate = await pool.query<{ shift: number }>(`SELECT shift FROM candidates WHERE roll_no = $1`, [roll]);
    const shift = candidate.rows[0]?.shift;
    if (shift === undefined) {
      return this.sendToReview(sheetId, 'UNKNOWN_ROLL', `roll number ${roll} has no admit card`, roll, null);
    }
    try {
      return await tx(pool, async (client) => {
        const now = clock.now();
        await lockRoll(client, roll);
        const absent = await client.query(`SELECT 1 FROM attendance WHERE roll_no = $1 AND status = 'ABSENT'`, [roll]);
        if (absent.rows.length > 0) {
          return this.reviewInTx(
            client,
            now,
            sheetId,
            'ABSENT_CANDIDATE',
            `roll number ${roll} is marked absent`,
            roll,
            null,
            answers,
          );
        }
        const updated = await client.query(
          `UPDATE sheets SET status = 'READ', roll_no = $2, shift = $3, answers = $4, source = 'SCAN', read_at = $5
           WHERE id = $1 AND status = 'RECEIVED'`,
          [sheetId, roll, shift, JSON.stringify(answers), now],
        );
        if (updated.rowCount === 0) {
          return 'skipped' as const;
        }
        await addEvent(
          client,
          PRODUCER,
          {
            type: 'SheetRead',
            aggregateId: sheetId,
            payload: { sheetId, rollNo: roll, shift, questions: answers.length, source: 'SCAN' },
          },
          now,
        );
        return 'read' as const;
      });
    } catch (err) {
      if (!isUniqueViolation(err)) {
        throw err;
      }
      const first = await pool.query<{ id: string }>(
        `SELECT id FROM sheets WHERE roll_no = $1 AND status = 'READ'`,
        [roll],
      );
      return this.sendToReview(
        sheetId,
        'CONFLICT',
        `another sheet for roll number ${roll} was read first`,
        roll,
        first.rows[0]?.id ?? null,
      );
    }
  }

  private async sendToReview(
    sheetId: string,
    reason: ReviewReason,
    detail: string,
    roll: string | null,
    relatedSheetId: string | null,
  ): Promise<'review' | 'skipped'> {
    const { pool, clock } = this.deps;
    return tx(pool, async (client) =>
      this.reviewInTx(client, clock.now(), sheetId, reason, detail, roll, relatedSheetId, null),
    );
  }

  private async reviewInTx(
    client: Client,
    now: Date,
    sheetId: string,
    reason: ReviewReason,
    detail: string,
    roll: string | null,
    relatedSheetId: string | null,
    answers: Answer[] | null,
  ): Promise<'review' | 'skipped'> {
    const updated = await client.query(
      `UPDATE sheets SET status = 'REVIEW', roll_no = $2, last_error = $3, answers = COALESCE($4::jsonb, answers)
       WHERE id = $1 AND status = 'RECEIVED'`,
      [sheetId, roll, detail, answers ? JSON.stringify(answers) : null],
    );
    if (updated.rowCount === 0) {
      return 'skipped';
    }
    await client.query(
      `INSERT INTO review_items (sheet_id, reason, detail, related_sheet_id, created_at)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT (sheet_id) DO NOTHING`,
      [sheetId, reason, detail, relatedSheetId, now],
    );
    await addEvent(
      client,
      PRODUCER,
      { type: 'SheetSentToReview', aggregateId: sheetId, payload: { sheetId, reason, detail } },
      now,
    );
    return 'review';
  }

  async listReview(status: string, limit: number) {
    const res = await this.deps.pool.query(
      `SELECT r.id, r.sheet_id AS "sheetId", r.reason, r.detail, r.status, r.related_sheet_id AS "relatedSheetId",
              s.sheet_no AS "sheetNo", s.roll_no AS "rollNo", r.created_at AS "createdAt"
       FROM review_items r JOIN sheets s ON s.id = r.sheet_id
       WHERE r.status = $1 ORDER BY r.id LIMIT $2`,
      [status, limit],
    );
    return res.rows;
  }

  async resolveReview(reviewId: number, reviewer: string, input: z.infer<typeof manualReadingSchema>) {
    const { pool, clock } = this.deps;
    try {
      return await tx(pool, async (client) => {
        const now = clock.now();
        await lockRoll(client, input.rollNo);
        const item = await client.query<{ sheet_id: string; status: string; reason: string }>(
          `SELECT sheet_id, status, reason FROM review_items WHERE id = $1 FOR UPDATE`,
          [reviewId],
        );
        const row = item.rows[0];
        if (!row) {
          throw new HttpError(404, 'review item not found', 'not_found');
        }
        if (row.status !== 'OPEN') {
          throw new HttpError(409, 'review item is already closed', 'already_closed');
        }
        const candidate = await client.query<{ shift: number }>(`SELECT shift FROM candidates WHERE roll_no = $1`, [
          input.rollNo,
        ]);
        const shift = candidate.rows[0]?.shift;
        if (shift === undefined) {
          throw new HttpError(422, 'roll number has no admit card', 'unknown_roll');
        }
        await client.query(
          `UPDATE sheets SET status = 'READ', roll_no = $2, shift = $3, answers = $4, source = 'MANUAL', read_at = $5
           WHERE id = $1 AND status = 'REVIEW'`,
          [row.sheet_id, input.rollNo, shift, JSON.stringify(input.answers), now],
        );
        if (row.reason === 'ABSENT_CANDIDATE') {
          await this.markPresent(client, now, input.rollNo);
        }
        await client.query(
          `UPDATE review_items SET status = 'RESOLVED', resolved_by = $2, resolution = 'MANUAL_ENTRY', resolved_at = $3
           WHERE id = $1`,
          [reviewId, reviewer, now],
        );
        await addEvent(
          client,
          PRODUCER,
          {
            type: 'SheetRead',
            aggregateId: row.sheet_id,
            payload: {
              sheetId: row.sheet_id,
              rollNo: input.rollNo,
              shift,
              questions: input.answers.length,
              source: 'MANUAL',
              reviewedBy: reviewer,
            },
          },
          now,
        );
        return { sheetId: row.sheet_id, rollNo: input.rollNo, shift };
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new HttpError(409, 'another sheet is already read for this roll number', 'roll_has_sheet');
      }
      throw err;
    }
  }

  async releaseReview(reviewId: number, reviewer: string, note: string | undefined) {
    const { pool, clock } = this.deps;
    try {
      return await tx(pool, async (client) => {
        const now = clock.now();
        const peek = await client.query<{ roll_no: string | null }>(
          `SELECT s.roll_no FROM review_items r JOIN sheets s ON s.id = r.sheet_id WHERE r.id = $1`,
          [reviewId],
        );
        if (!peek.rows[0]) {
          throw new HttpError(404, 'review item not found', 'not_found');
        }
        if (peek.rows[0].roll_no) {
          await lockRoll(client, peek.rows[0].roll_no);
        }
        const item = await client.query<{ sheet_id: string; status: string; reason: string }>(
          `SELECT sheet_id, status, reason FROM review_items WHERE id = $1 FOR UPDATE`,
          [reviewId],
        );
        const row = item.rows[0];
        if (!row) {
          throw new HttpError(404, 'review item not found', 'not_found');
        }
        if (row.status !== 'OPEN') {
          throw new HttpError(409, 'review item is already closed', 'already_closed');
        }
        if (row.reason !== 'ABSENT_CANDIDATE') {
          throw new HttpError(422, 'only a sheet held for an absent candidate can be released', 'not_an_absent_item');
        }
        const sheet = await client.query<{ roll_no: string | null; answers: unknown[] | null }>(
          `SELECT roll_no, answers FROM sheets WHERE id = $1 FOR UPDATE`,
          [row.sheet_id],
        );
        const held = sheet.rows[0];
        if (!held?.roll_no || !held.answers) {
          throw new HttpError(409, 'the held sheet has no readings to release', 'no_readings');
        }
        const candidate = await client.query<{ shift: number }>(`SELECT shift FROM candidates WHERE roll_no = $1`, [
          held.roll_no,
        ]);
        const shift = candidate.rows[0]?.shift;
        if (shift === undefined) {
          throw new HttpError(422, 'roll number has no admit card', 'unknown_roll');
        }
        await this.markPresent(client, now, held.roll_no);
        await client.query(
          `UPDATE sheets SET status = 'READ', shift = $2, source = COALESCE(source, 'SCAN'), read_at = COALESCE(read_at, $3)
           WHERE id = $1 AND status = 'REVIEW'`,
          [row.sheet_id, shift, now],
        );
        await client.query(
          `UPDATE review_items SET status = 'RESOLVED', resolved_by = $2, resolution = $3, resolved_at = $4
           WHERE id = $1`,
          [reviewId, reviewer, note ? `RELEASED_AS_PRESENT: ${note}` : 'RELEASED_AS_PRESENT', now],
        );
        await addEvent(
          client,
          PRODUCER,
          {
            type: 'SheetRead',
            aggregateId: row.sheet_id,
            payload: {
              sheetId: row.sheet_id,
              rollNo: held.roll_no,
              shift,
              questions: held.answers.length,
              source: 'SCAN',
              reviewedBy: reviewer,
            },
          },
          now,
        );
        return { sheetId: row.sheet_id, rollNo: held.roll_no, shift };
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new HttpError(409, 'another sheet is already read for this roll number', 'roll_has_sheet');
      }
      throw err;
    }
  }

  async rejectReview(reviewId: number, reviewer: string, reason: string) {
    const { pool, clock } = this.deps;
    return tx(pool, async (client) => {
      const now = clock.now();
      const item = await client.query<{ sheet_id: string; status: string }>(
        `SELECT sheet_id, status FROM review_items WHERE id = $1 FOR UPDATE`,
        [reviewId],
      );
      const row = item.rows[0];
      if (!row) {
        throw new HttpError(404, 'review item not found', 'not_found');
      }
      if (row.status !== 'OPEN') {
        throw new HttpError(409, 'review item is already closed', 'already_closed');
      }
      await client.query(`UPDATE sheets SET status = 'REJECTED' WHERE id = $1 AND status = 'REVIEW'`, [row.sheet_id]);
      await client.query(
        `UPDATE review_items SET status = 'REJECTED', resolved_by = $2, resolution = $3, resolved_at = $4 WHERE id = $1`,
        [reviewId, reviewer, reason, now],
      );
      await addEvent(
        client,
        PRODUCER,
        { type: 'SheetRejected', aggregateId: row.sheet_id, payload: { sheetId: row.sheet_id, reason, reviewedBy: reviewer } },
        now,
      );
      return { sheetId: row.sheet_id };
    });
  }

  async summary(): Promise<Record<string, number>> {
    const res = await this.deps.pool.query<{ status: string; n: number }>(
      `SELECT status, count(*)::int AS n FROM sheets GROUP BY status`,
    );
    const out: Record<string, number> = Object.fromEntries(SHEET_STATUSES.map((s) => [s, 0]));
    for (const row of res.rows) {
      out[row.status] = row.n;
    }
    return out;
  }

  async audit(): Promise<ScanAudit> {
    const { pool } = this.deps;
    const totals = await pool.query<{ sheets: number; events: number }>(
      `SELECT (SELECT count(*)::int FROM sheets) AS sheets,
              (SELECT count(*)::int FROM outbox WHERE type = 'SheetReceived') AS events`,
    );
    const dupes = await pool.query<{ aggregate_id: string }>(
      `SELECT aggregate_id FROM outbox WHERE type = 'SheetReceived'
       GROUP BY aggregate_id HAVING count(*) > 1 LIMIT 100`,
    );
    const reviewNoItem = await pool.query<{ id: string }>(
      `SELECT s.id FROM sheets s LEFT JOIN review_items r ON r.sheet_id = s.id AND r.status = 'OPEN'
       WHERE s.status = 'REVIEW' AND r.id IS NULL LIMIT 100`,
    );
    const itemOnWrongSheet = await pool.query<{ id: number }>(
      `SELECT r.id FROM review_items r JOIN sheets s ON s.id = r.sheet_id
       WHERE r.status = 'OPEN' AND s.status <> 'REVIEW' LIMIT 100`,
    );
    const unknownRoll = await pool.query<{ id: string }>(
      `SELECT s.id FROM sheets s LEFT JOIN candidates c ON c.roll_no = s.roll_no
       WHERE s.status = 'READ' AND c.roll_no IS NULL LIMIT 100`,
    );
    const readButAbsent = await pool.query<{ id: string }>(
      `SELECT s.id FROM sheets s JOIN attendance a ON a.roll_no = s.roll_no
       WHERE s.status = 'READ' AND a.status = 'ABSENT' LIMIT 100`,
    );
    const noAlert = await pool.query<{ id: string }>(
      `SELECT s.id FROM sheets s
       WHERE s.status = 'QUARANTINED'
         AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.type = 'SheetQuarantined' AND o.aggregate_id = s.id::text)
       LIMIT 100`,
    );
    const stuck = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM sheets WHERE status = 'RECEIVED'`);
    const result: ScanAudit = {
      ok: false,
      sheets: totals.rows[0]?.sheets ?? 0,
      receivedEvents: totals.rows[0]?.events ?? 0,
      duplicateReceivedEvents: dupes.rows.map((r) => r.aggregate_id),
      reviewSheetsWithoutOpenItem: reviewNoItem.rows.map((r) => r.id),
      openItemsOnNonReviewSheets: itemOnWrongSheet.rows.map((r) => r.id),
      readSheetsOfUnknownRoll: unknownRoll.rows.map((r) => r.id),
      readSheetsOfAbsentCandidates: readButAbsent.rows.map((r) => r.id),
      quarantinedWithoutAlert: noAlert.rows.map((r) => r.id),
      stuckReceived: stuck.rows[0]?.n ?? 0,
    };
    result.ok =
      result.sheets === result.receivedEvents &&
      result.duplicateReceivedEvents.length === 0 &&
      result.reviewSheetsWithoutOpenItem.length === 0 &&
      result.openItemsOnNonReviewSheets.length === 0 &&
      result.readSheetsOfUnknownRoll.length === 0 &&
      result.readSheetsOfAbsentCandidates.length === 0 &&
      result.quarantinedWithoutAlert.length === 0;
    return result;
  }

  startWorkers(): { close(force?: boolean): Promise<void> } {
    const { config, logger } = this.deps;
    const worker = new Worker(
      READ_QUEUE,
      async (job) => {
        const data = job.data as { sheetId: string };
        return this.processSheet(data.sheetId);
      },
      {
        connection: bullConnection(),
        prefix: config.queuePrefix,
        concurrency: config.concurrency,
        lockDuration: config.lockDurationMs,
        stalledInterval: config.stalledIntervalMs,
        maxStalledCount: 10,
      },
    );
    worker.on('error', (err) => logger.error({ err }, 'scan worker error'));
    worker.on('failed', (job, err) => logger.warn({ err, jobId: job?.id }, 'sheet job failed'));
    return {
      async close(force = false) {
        await worker.close(force);
      },
    };
  }
}

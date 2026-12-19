import { createHmac, timingSafeEqual } from 'node:crypto';
import { Queue, Worker, type ConnectionOptions } from 'bullmq';
import type { Clock } from '../../common/clock.js';
import { env, envInt } from '../../common/config.js';
import { tx, type Pool } from '../../common/db.js';
import { HttpError } from '../../common/http.js';
import type { Logger } from '../../common/logger.js';
import type { ObjectStore } from '../../common/objectStore.js';
import { addEvent } from '../../common/outbox.js';
import { redisUrl } from '../../common/services.js';
import { PRODUCER } from './service.js';
import { formatRollNo, renderAdmitCard } from './pdf.js';

export const BULK_QUEUE = 'admit-bulk';
export const URGENT_QUEUE = 'admit-urgent';
const CARD_LOCK = 7002;

export type Lane = 'bulk' | 'urgent';

export interface CardConfig {
  chunkSize: number;
  qrSecret: string;
  publicBaseUrl: string;
  lockDurationMs: number;
  stalledIntervalMs: number;
  queuePrefix: string;
  bulkConcurrency: number;
  urgentConcurrency: number;
  cardParallelism: number;
  cardDelayMs: number;
  crashAfter: number | null;
  requeueAfterMs: number;
}

export function loadCardConfig(): CardConfig {
  const crash = envInt('ADMIT_CRASH_AFTER', 0);
  return {
    chunkSize: envInt('ADMIT_CHUNK_SIZE', 500),
    qrSecret: env('ADMIT_QR_SECRET', 'dev-only-qr-secret'),
    publicBaseUrl: env('ALLOCATION_PUBLIC_URL', 'http://localhost:3002'),
    lockDurationMs: envInt('ADMIT_LOCK_MS', 30000),
    stalledIntervalMs: envInt('ADMIT_STALL_MS', 30000),
    queuePrefix: env('ADMIT_QUEUE_PREFIX', 'parikshahub'),
    bulkConcurrency: envInt('ADMIT_BULK_CONCURRENCY', 2),
    urgentConcurrency: envInt('ADMIT_URGENT_CONCURRENCY', 2),
    cardParallelism: envInt('ADMIT_PARALLEL', 8),
    cardDelayMs: envInt('ADMIT_CARD_DELAY_MS', 0),
    crashAfter: crash > 0 ? crash : null,
    requeueAfterMs: envInt('ADMIT_REQUEUE_AFTER_MS', 60000),
  };
}

export function bullConnection(url = redisUrl()): ConnectionOptions {
  const parsed = new URL(url);
  return {
    host: parsed.hostname,
    port: Number(parsed.port || 6379),
    username: parsed.username || undefined,
    password: parsed.password || undefined,
  };
}

export interface CardQueues {
  bulk: Queue;
  urgent: Queue;
  close(): Promise<void>;
}

export function createCardQueues(config: CardConfig, url = redisUrl()): CardQueues {
  const connection = bullConnection(url);
  const bulk = new Queue(BULK_QUEUE, { connection, prefix: config.queuePrefix });
  const urgent = new Queue(URGENT_QUEUE, { connection, prefix: config.queuePrefix });
  return {
    bulk,
    urgent,
    async close() {
      await bulk.close();
      await urgent.close();
    },
  };
}

const JOB_OPTIONS = {
  attempts: 5,
  backoff: { type: 'exponential' as const, delay: 1000 },
  removeOnComplete: true,
  removeOnFail: true,
};

export interface IssueOptions {
  lane: Lane;
  reason: string;
  applicantIds?: string[];
  force?: boolean;
  onlyExisting?: boolean;
}

export interface IssueResult {
  batchId: string;
  created: number;
  chunks: number;
}

export type CardStatus =
  | { status: 'NO_SEAT' }
  | { status: 'NOT_ISSUED' }
  | { status: 'GENERATING'; version: number }
  | {
      status: 'READY';
      version: number;
      rollNo: string;
      centreId: string;
      centreName: string;
      district: string;
      shift: number;
      verifyToken: string;
      verifyUrl: string;
    };

export type VerifyResult =
  | { valid: true; centreName: string; district: string; shift: number }
  | { valid: false };

interface LatestRow {
  version: number | null;
  status: string | null;
  centre_id: string | null;
  centre_name: string | null;
  district: string | null;
  shift: number | null;
  roll_no: string | null;
  seat_centre: string | null;
  seat_shift: number | null;
}

const LATEST_CARD_WITH_SEAT = `
  SELECT c.version, c.status, c.centre_id, ce.name AS centre_name, ce.district, c.shift,
         r.roll_no::text AS roll_no, s.centre_id AS seat_centre, s.shift AS seat_shift
  FROM applicants a
  LEFT JOIN seat_assignments sa ON sa.applicant_id = a.id
  LEFT JOIN slots s ON s.id = sa.slot_id
  LEFT JOIN LATERAL (
    SELECT * FROM admit_cards m WHERE m.applicant_id = a.id ORDER BY m.version DESC LIMIT 1
  ) c ON true
  LEFT JOIN centres ce ON ce.id = c.centre_id
  LEFT JOIN roll_numbers r ON r.applicant_id = a.id
  WHERE a.id = $1`;

export class CardService {
  private processedHere = 0;

  constructor(
    private readonly deps: {
      pool: Pool;
      clock: Clock;
      logger: Logger;
      store: ObjectStore;
      config: CardConfig;
      queues: CardQueues;
    },
  ) {}

  signToken(applicantId: string, version: number): string {
    const body = `${applicantId}.${version}`;
    const sig = createHmac('sha256', this.deps.config.qrSecret).update(body).digest('hex').slice(0, 32);
    return `v1.${body}.${sig}`;
  }

  parseToken(token: string): { applicantId: string; version: number } | null {
    const parts = token.split('.');
    if (parts.length !== 4 || parts[0] !== 'v1') {
      return null;
    }
    const [, applicantId, versionText, sig] = parts as [string, string, string, string];
    const version = Number(versionText);
    if (!Number.isInteger(version) || version < 1) {
      return null;
    }
    const expected = createHmac('sha256', this.deps.config.qrSecret)
      .update(`${applicantId}.${version}`)
      .digest('hex')
      .slice(0, 32);
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      return null;
    }
    return { applicantId, version };
  }

  async issueCards(opts: IssueOptions): Promise<IssueResult> {
    const { pool, clock, config } = this.deps;
    const ids = opts.applicantIds ?? null;
    const batchId = opts.lane === 'bulk' ? `batch-${clock.now().getTime().toString(36)}-${Math.random().toString(36).slice(2, 8)}` : 'urgent';
    const created = await tx(pool, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1)', [CARD_LOCK]);
      await client.query(
        `INSERT INTO roll_numbers (applicant_id)
         SELECT sa.applicant_id
         FROM seat_assignments sa JOIN slots s ON s.id = sa.slot_id
         WHERE ($1::uuid[] IS NULL OR sa.applicant_id = ANY($1::uuid[]))
           AND NOT EXISTS (SELECT 1 FROM roll_numbers r WHERE r.applicant_id = sa.applicant_id)
         ORDER BY s.centre_id, s.shift, sa.applicant_id`,
        [ids],
      );
      const inserted = await client.query<{ applicant_id: string; version: number; chunk_no: number | null }>(
        `WITH seated AS (
           SELECT sa.applicant_id, s.centre_id, s.shift
           FROM seat_assignments sa JOIN slots s ON s.id = sa.slot_id
           WHERE ($1::uuid[] IS NULL OR sa.applicant_id = ANY($1::uuid[]))
         ), latest AS (
           SELECT DISTINCT ON (applicant_id) applicant_id, version, status, centre_id, shift
           FROM admit_cards
           WHERE ($1::uuid[] IS NULL OR applicant_id = ANY($1::uuid[]))
           ORDER BY applicant_id, version DESC
         ), todo AS (
           SELECT se.applicant_id, se.centre_id, se.shift, COALESCE(l.version, 0) + 1 AS version,
                  row_number() OVER (ORDER BY se.applicant_id) - 1 AS rn
           FROM seated se LEFT JOIN latest l ON l.applicant_id = se.applicant_id
           WHERE ($4::boolean IS NOT TRUE OR l.applicant_id IS NOT NULL)
             AND (
               (l.applicant_id IS NULL)
               OR (l.centre_id <> se.centre_id OR l.shift <> se.shift)
               OR ($2::boolean AND l.status <> 'PENDING')
             )
         )
         INSERT INTO admit_cards (applicant_id, version, centre_id, shift, status, reason, batch_id, chunk_no)
         SELECT applicant_id, version, centre_id, shift, 'PENDING', $3,
                CASE WHEN $6::boolean THEN $5 ELSE 'urgent' END,
                CASE WHEN $6::boolean THEN (rn / $7::int)::int ELSE NULL END
         FROM todo
         RETURNING applicant_id, version, chunk_no`,
        [
          ids,
          opts.force ?? false,
          opts.reason,
          opts.onlyExisting ?? false,
          batchId,
          opts.lane === 'bulk',
          config.chunkSize,
        ],
      );
      return inserted.rows;
    });
    const chunkNos = [...new Set(created.map((r) => r.chunk_no).filter((n): n is number => n !== null))];
    await this.enqueue(
      opts.lane,
      opts.lane === 'bulk'
        ? chunkNos.map((chunkNo) => ({ batchId, chunkNo }))
        : created.map((r) => ({ applicantId: r.applicant_id, version: r.version })),
    );
    return { batchId, created: created.length, chunks: chunkNos.length };
  }

  private async enqueue(
    lane: Lane,
    jobs: ({ batchId: string; chunkNo: number } | { applicantId: string; version: number })[],
  ): Promise<void> {
    if (jobs.length === 0) {
      return;
    }
    const queue = lane === 'bulk' ? this.deps.queues.bulk : this.deps.queues.urgent;
    try {
      await queue.addBulk(
        jobs.map((data) => ({
          name: lane === 'bulk' ? 'chunk' : 'card',
          data,
          opts: {
            ...JOB_OPTIONS,
            jobId: 'chunkNo' in data ? `${data.batchId}__${data.chunkNo}` : `${data.applicantId}__${data.version}`,
          },
        })),
      );
    } catch (err) {
      this.deps.logger.warn({ err, lane }, 'could not enqueue card jobs, the sweeper will pick them up');
    }
  }

  async requeuePending(): Promise<{ chunks: number; cards: number }> {
    const { pool, clock, config } = this.deps;
    const cutoff = new Date(clock.now().getTime() - config.requeueAfterMs);
    const chunks = await pool.query<{ batch_id: string; chunk_no: number }>(
      `SELECT DISTINCT batch_id, chunk_no FROM admit_cards
       WHERE status = 'PENDING' AND chunk_no IS NOT NULL AND created_at <= $1`,
      [cutoff],
    );
    const cards = await pool.query<{ applicant_id: string; version: number }>(
      `SELECT applicant_id, version FROM admit_cards
       WHERE status = 'PENDING' AND chunk_no IS NULL AND created_at <= $1
       ORDER BY created_at LIMIT 1000`,
      [cutoff],
    );
    await this.enqueue(
      'bulk',
      chunks.rows.map((r) => ({ batchId: r.batch_id, chunkNo: r.chunk_no })),
    );
    await this.enqueue(
      'urgent',
      cards.rows.map((r) => ({ applicantId: r.applicant_id, version: r.version })),
    );
    return { chunks: chunks.rows.length, cards: cards.rows.length };
  }

  async processChunk(batchId: string, chunkNo: number): Promise<number> {
    const { pool, config } = this.deps;
    let done = 0;
    for (;;) {
      const pending = await pool.query<{ applicant_id: string; version: number }>(
        `SELECT applicant_id, version FROM admit_cards
         WHERE batch_id = $1 AND chunk_no = $2 AND status = 'PENDING'
         ORDER BY applicant_id LIMIT $3`,
        [batchId, chunkNo, config.cardParallelism * 4],
      );
      if (pending.rows.length === 0) {
        return done;
      }
      const queue = [...pending.rows];
      const lanes = Array.from({ length: config.cardParallelism }, async () => {
        for (;;) {
          const next = queue.shift();
          if (!next) {
            return;
          }
          await this.generateOne(next.applicant_id, next.version);
          done += 1;
        }
      });
      await Promise.all(lanes);
    }
  }

  async generateOne(applicantId: string, version: number): Promise<'issued' | 'skipped'> {
    const { pool, clock, store, config } = this.deps;
    const found = await pool.query<{
      status: string;
      latest: number;
      full_name: string;
      date_of_birth: string;
      needs_ground_floor: boolean;
      needs_scribe: boolean;
      centre_id: string;
      centre_name: string;
      district: string;
      shift: number;
      roll_no: string;
      reason: string;
    }>(
      `SELECT c.status, c.centre_id, c.shift, c.reason,
              (SELECT max(version) FROM admit_cards m WHERE m.applicant_id = c.applicant_id) AS latest,
              a.full_name, a.date_of_birth, a.needs_ground_floor, a.needs_scribe,
              ce.name AS centre_name, ce.district, r.roll_no::text AS roll_no
       FROM admit_cards c
       JOIN applicants a ON a.id = c.applicant_id
       JOIN centres ce ON ce.id = c.centre_id
       JOIN roll_numbers r ON r.applicant_id = c.applicant_id
       WHERE c.applicant_id = $1 AND c.version = $2`,
      [applicantId, version],
    );
    const row = found.rows[0];
    if (!row || row.status !== 'PENDING') {
      return 'skipped';
    }
    if (row.latest > version) {
      await pool.query(
        `UPDATE admit_cards SET status = 'SUPERSEDED' WHERE applicant_id = $1 AND version = $2 AND status = 'PENDING'`,
        [applicantId, version],
      );
      return 'skipped';
    }
    if (config.cardDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, config.cardDelayMs));
    }
    const token = this.signToken(applicantId, version);
    const pdf = await renderAdmitCard({
      rollNo: formatRollNo(Number(row.roll_no)),
      fullName: row.full_name,
      dateOfBirth: row.date_of_birth,
      centreName: row.centre_name,
      district: row.district,
      shift: row.shift,
      version,
      needsGroundFloor: row.needs_ground_floor,
      needsScribe: row.needs_scribe,
      verifyUrl: `${config.publicBaseUrl}/verify/${token}`,
    });
    const key = `admit-cards/${applicantId}/v${version}.pdf`;
    await store.put(key, pdf, 'application/pdf');
    const issued = await tx(pool, async (client) => {
      const now = clock.now();
      const updated = await client.query(
        `UPDATE admit_cards SET status = 'READY', object_key = $3, ready_at = $4
         WHERE applicant_id = $1 AND version = $2 AND status = 'PENDING'`,
        [applicantId, version, key, now],
      );
      if (updated.rowCount === 0) {
        return false;
      }
      await addEvent(
        client,
        PRODUCER,
        {
          type: 'AdmitCardIssued',
          aggregateId: applicantId,
          payload: {
            applicantId,
            version,
            rollNo: formatRollNo(Number(row.roll_no)),
            centreId: row.centre_id,
            centreName: row.centre_name,
            district: row.district,
            shift: row.shift,
            reason: row.reason,
          },
        },
        now,
      );
      return true;
    });
    this.processedHere += 1;
    if (config.crashAfter !== null && this.processedHere >= config.crashAfter) {
      process.kill(process.pid, 'SIGKILL');
    }
    return issued ? 'issued' : 'skipped';
  }

  async getStatus(applicantId: string): Promise<CardStatus> {
    const { pool, config } = this.deps;
    const found = await pool.query<LatestRow>(LATEST_CARD_WITH_SEAT, [applicantId]);
    const row = found.rows[0];
    if (!row) {
      throw new HttpError(404, 'applicant not known to allocation', 'not_found');
    }
    if (row.seat_centre === null) {
      return { status: 'NO_SEAT' };
    }
    if (row.version === null) {
      return { status: 'NOT_ISSUED' };
    }
    const matchesSeat = row.centre_id === row.seat_centre && row.shift === row.seat_shift;
    if (row.status !== 'READY' || !matchesSeat) {
      return { status: 'GENERATING', version: row.version };
    }
    const token = this.signToken(applicantId, row.version);
    return {
      status: 'READY',
      version: row.version,
      rollNo: formatRollNo(Number(row.roll_no ?? 0)),
      centreId: row.centre_id ?? '',
      centreName: row.centre_name ?? '',
      district: row.district ?? '',
      shift: row.shift ?? 0,
      verifyToken: token,
      verifyUrl: `${config.publicBaseUrl}/verify/${token}`,
    };
  }

  async download(
    applicantId: string,
  ): Promise<{ kind: 'ready'; body: Buffer; version: number } | { kind: 'pending'; status: CardStatus }> {
    const status = await this.getStatus(applicantId);
    if (status.status !== 'READY') {
      return { kind: 'pending', status };
    }
    const body = await this.deps.store.get(`admit-cards/${applicantId}/v${status.version}.pdf`);
    if (!body) {
      throw new HttpError(503, 'card file is not available yet, try again shortly', 'object_missing');
    }
    return { kind: 'ready', body, version: status.version };
  }

  async verify(token: string): Promise<VerifyResult> {
    const parsed = this.parseToken(token);
    if (!parsed) {
      return { valid: false };
    }
    const found = await this.deps.pool.query<LatestRow>(LATEST_CARD_WITH_SEAT, [parsed.applicantId]);
    const row = found.rows[0];
    if (
      !row ||
      row.version !== parsed.version ||
      row.status !== 'READY' ||
      row.seat_centre === null ||
      row.centre_id !== row.seat_centre ||
      row.shift !== row.seat_shift
    ) {
      return { valid: false };
    }
    return {
      valid: true,
      centreName: row.centre_name ?? '',
      district: row.district ?? '',
      shift: row.shift ?? 0,
    };
  }

  async batchProgress(batchId: string): Promise<Record<string, number>> {
    const res = await this.deps.pool.query<{ status: string; n: number }>(
      `SELECT status, count(*)::int AS n FROM admit_cards WHERE batch_id = $1 GROUP BY status`,
      [batchId],
    );
    const out: Record<string, number> = { PENDING: 0, READY: 0, SUPERSEDED: 0 };
    for (const row of res.rows) {
      out[row.status] = row.n;
    }
    return out;
  }

  async audit(): Promise<{
    ok: boolean;
    staleLatestCards: string[];
    duplicateIssuedEvents: string[];
    readyWithoutObjectKey: string[];
    pendingCards: number;
  }> {
    const { pool } = this.deps;
    const stale = await pool.query<{ applicant_id: string }>(
      `SELECT l.applicant_id
       FROM (
         SELECT DISTINCT ON (applicant_id) applicant_id, centre_id, shift, status
         FROM admit_cards ORDER BY applicant_id, version DESC
       ) l
       LEFT JOIN seat_assignments sa ON sa.applicant_id = l.applicant_id
       LEFT JOIN slots s ON s.id = sa.slot_id
       WHERE l.status = 'READY' AND (s.id IS NULL OR l.centre_id <> s.centre_id OR l.shift <> s.shift)
       LIMIT 100`,
    );
    const dupes = await pool.query<{ aggregate_id: string }>(
      `SELECT aggregate_id FROM outbox WHERE type = 'AdmitCardIssued'
       GROUP BY aggregate_id, payload->>'version' HAVING count(*) > 1 LIMIT 100`,
    );
    const noKey = await pool.query<{ applicant_id: string }>(
      `SELECT applicant_id FROM admit_cards WHERE status = 'READY' AND object_key IS NULL LIMIT 100`,
    );
    const pending = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM admit_cards WHERE status = 'PENDING'`,
    );
    const result = {
      staleLatestCards: stale.rows.map((r) => r.applicant_id),
      duplicateIssuedEvents: dupes.rows.map((r) => r.aggregate_id),
      readyWithoutObjectKey: noKey.rows.map((r) => r.applicant_id),
      pendingCards: pending.rows[0]?.n ?? 0,
    };
    return {
      ok:
        result.staleLatestCards.length === 0 &&
        result.duplicateIssuedEvents.length === 0 &&
        result.readyWithoutObjectKey.length === 0,
      ...result,
    };
  }

  startWorkers(which: 'bulk' | 'urgent' | 'both' = 'both'): { close(force?: boolean): Promise<void> } {
    const { config } = this.deps;
    const connection = bullConnection();
    const base = {
      connection,
      prefix: config.queuePrefix,
      lockDuration: config.lockDurationMs,
      stalledInterval: config.stalledIntervalMs,
      maxStalledCount: 10,
    };
    const workers: Worker[] = [];
    if (which !== 'urgent') {
      workers.push(
        new Worker(
          BULK_QUEUE,
          async (job) => {
            const data = job.data as { batchId: string; chunkNo: number };
            return this.processChunk(data.batchId, data.chunkNo);
          },
          { ...base, concurrency: config.bulkConcurrency },
        ),
      );
    }
    if (which !== 'bulk') {
      workers.push(
        new Worker(
          URGENT_QUEUE,
          async (job) => {
            const data = job.data as { applicantId: string; version: number };
            return this.generateOne(data.applicantId, data.version);
          },
          { ...base, concurrency: config.urgentConcurrency },
        ),
      );
    }
    for (const worker of workers) {
      worker.on('error', (err) => this.deps.logger.error({ err }, 'card worker error'));
      worker.on('failed', (job, err) => this.deps.logger.warn({ err, jobId: job?.id }, 'card job failed'));
    }
    return {
      async close(force = false) {
        await Promise.all(workers.map((w) => w.close(force)));
      },
    };
  }
}

import { z } from 'zod';
import type { Clock } from '../../common/clock.js';
import { tx, type Client, type Pool } from '../../common/db.js';
import { envelopeSchema, type EventEnvelope } from '../../common/events.js';
import { HttpError } from '../../common/http.js';
import { processOnce } from '../../common/inbox.js';
import type { Logger } from '../../common/logger.js';
import { addEvent } from '../../common/outbox.js';
import { sleep } from '../../common/util.js';

export const PRODUCER = 'results';
const CONSUMER = 'results';
const STAGE_LOCK = 7020;

export const ROLL_PATTERN = /^PH26\d{7}$/;

const candidateScoredSchema = z.object({
  rollNo: z.string().regex(ROLL_PATTERN),
  applicantId: z.uuid(),
  shift: z.number().int(),
  keyVersion: z.number().int(),
  normalisationVersion: z.number().int(),
  rawQuarters: z.number().int(),
  wrongAnswers: z.number().int().min(0),
  normalisedMarks: z.string().regex(/^-?\d+(\.\d+)?$/),
  changes: z
    .array(
      z.object({
        questionNo: z.number().int(),
        fromVersion: z.number().int(),
        toVersion: z.number().int(),
        beforeQuarters: z.number().int(),
        afterQuarters: z.number().int(),
      }),
    )
    .default([]),
});

const normalisationCompletedSchema = z.object({
  version: z.number().int(),
  formula: z.string(),
  candidates: z.number().int().min(1),
  keyVersions: z.record(z.string(), z.number().int()),
});

const keyVersionPublishedSchema = z.object({
  version: z.number().int(),
  runId: z.uuid(),
});

const keyRevisionAppliedSchema = z.object({
  runId: z.uuid(),
  kind: z.string(),
  keyVersion: z.number().int(),
  normalisationVersion: z.number().int(),
});

const runFailedSchema = z.object({
  runId: z.uuid(),
  keyVersion: z.number().int(),
});

const applicationCompletedSchema = z.object({
  applicantId: z.uuid(),
  dateOfBirth: z.iso.date(),
});

export const stageSchema = z.object({
  publishAt: z.iso.datetime({ offset: true }),
  reason: z.string().min(3).max(500),
  normalisationVersion: z.number().int().min(1).optional(),
  rebuildOf: z.number().int().min(1).optional(),
});

export type StageInput = z.infer<typeof stageSchema>;

export const lookupSchema = z.object({
  rollNo: z.string().regex(ROLL_PATTERN),
  dob: z.iso.date(),
});

export function quartersToMarks(quarters: number): string {
  const sign = quarters < 0 ? '-' : '';
  const abs = Math.abs(quarters);
  const frac = ['00', '25', '50', '75'][abs % 4] as string;
  return `${sign}${Math.floor(abs / 4)}.${frac}`;
}

export interface LookupResult {
  rollNo: string;
  shift: number;
  rawMarks: string;
  normalisedMarks: string;
  rank: number;
  outOf: number;
  revision: number;
  publishedAt: string;
  reason: string;
  previous: { revision: number; publishedAt: string; rawMarks: string; normalisedMarks: string; rank: number } | null;
  changes: { questionNo: number; fromKeyVersion: number; toKeyVersion: number; before: string; after: string }[];
}

export interface ResultsAudit {
  ok: boolean;
  revisions: number;
  wrongRowCounts: number[];
  rankMismatches: number[];
  revisionsOutOfOrder: number[];
  announcedWithoutEvent: number[];
  announcedTwice: number[];
  openKeyRuns: number;
}

export class ResultsService {
  constructor(private readonly deps: { pool: Pool; clock: Clock; logger: Logger }) {}

  async handleScoringEvent(raw: EventEnvelope): Promise<boolean> {
    const event = envelopeSchema.parse(raw);
    const { pool } = this.deps;
    switch (event.type) {
      case 'CandidateScored': {
        const p = candidateScoredSchema.parse(event.payload);
        return processOnce(pool, CONSUMER, event, async (client) => {
          await client.query(
            `INSERT INTO staged_scores (norm_version, roll_no, applicant_id, shift, key_version, raw_quarters, wrong, normalised, changes)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb) ON CONFLICT DO NOTHING`,
            [p.normalisationVersion, p.rollNo, p.applicantId, p.shift, p.keyVersion, p.rawQuarters, p.wrongAnswers, p.normalisedMarks, JSON.stringify(p.changes)],
          );
        });
      }
      case 'NormalisationCompleted': {
        const p = normalisationCompletedSchema.parse(event.payload);
        return processOnce(pool, CONSUMER, event, async (client) => {
          await client.query(
            `INSERT INTO norm_versions (version, candidates, formula, key_versions)
             VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
            [p.version, p.candidates, p.formula, JSON.stringify(p.keyVersions)],
          );
        });
      }
      case 'KeyVersionPublished': {
        const p = keyVersionPublishedSchema.parse(event.payload);
        return processOnce(pool, CONSUMER, event, async (client) => {
          await client.query(
            `INSERT INTO revision_runs (run_id, key_version, kind) VALUES ($1, $2, 'KEY_REVISION')
             ON CONFLICT DO NOTHING`,
            [p.runId, p.version],
          );
        });
      }
      case 'KeyRevisionApplied': {
        const p = keyRevisionAppliedSchema.parse(event.payload);
        return processOnce(pool, CONSUMER, event, async (client) => {
          await client.query(
            `INSERT INTO revision_runs (run_id, key_version, kind, applied_at, norm_version)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (run_id) DO UPDATE SET applied_at = EXCLUDED.applied_at, norm_version = EXCLUDED.norm_version`,
            [p.runId, p.keyVersion, p.kind, event.occurredAt, p.normalisationVersion],
          );
        });
      }
      case 'RevisionRunFailed': {
        const p = runFailedSchema.parse(event.payload);
        return processOnce(pool, CONSUMER, event, async (client) => {
          await client.query(
            `INSERT INTO revision_runs (run_id, key_version, kind, failed) VALUES ($1, $2, 'KEY_REVISION', true)
             ON CONFLICT (run_id) DO UPDATE SET failed = true WHERE revision_runs.applied_at IS NULL`,
            [p.runId, p.keyVersion],
          );
        });
      }
      default:
        return false;
    }
  }

  async handleRegistrationEvent(raw: EventEnvelope): Promise<boolean> {
    const event = envelopeSchema.parse(raw);
    if (event.type !== 'ApplicationCompleted') {
      return false;
    }
    const p = applicationCompletedSchema.parse(event.payload);
    return processOnce(this.deps.pool, CONSUMER, event, async (client) => {
      await client.query(
        `INSERT INTO applicants (applicant_id, date_of_birth) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [p.applicantId, p.dateOfBirth],
      );
    });
  }

  async readiness() {
    const { pool } = this.deps;
    const norm = await pool.query<{ version: number; candidates: number }>(
      `SELECT version, candidates FROM norm_versions ORDER BY version DESC LIMIT 1`,
    );
    const latest = norm.rows[0] ?? null;
    const open = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM revision_runs WHERE applied_at IS NULL`,
    );
    const lastRev = await pool.query<{ revision: number; norm_version: number; publish_at: Date }>(
      `SELECT revision, norm_version, publish_at FROM result_revisions ORDER BY revision DESC LIMIT 1`,
    );
    let staged = 0;
    let missingDob = 0;
    if (latest) {
      const counts = await pool.query<{ staged: number; missing: number }>(
        `SELECT count(*)::int AS staged,
                count(*) FILTER (WHERE a.applicant_id IS NULL)::int AS missing
         FROM staged_scores s LEFT JOIN applicants a ON a.applicant_id = s.applicant_id
         WHERE s.norm_version = $1`,
        [latest.version],
      );
      staged = counts.rows[0]?.staged ?? 0;
      missingDob = counts.rows[0]?.missing ?? 0;
    }
    const last = lastRev.rows[0];
    const blockers: string[] = [];
    if (!latest) {
      blockers.push('no normalisation has been announced yet');
    } else {
      if (staged !== latest.candidates) {
        blockers.push(`${staged} of ${latest.candidates} candidate scores have arrived`);
      }
      if (missingDob > 0) {
        blockers.push(`${missingDob} candidates have no date of birth on file`);
      }
      if (last && last.norm_version === latest.version) {
        blockers.push('this normalisation is already staged as a revision');
      }
    }
    if ((open.rows[0]?.n ?? 0) > 0) {
      blockers.push(`${open.rows[0]?.n} key revisions are not finished`);
    }
    return {
      latestNormalisation: latest?.version ?? null,
      expectedCandidates: latest?.candidates ?? null,
      stagedScores: staged,
      missingDateOfBirth: missingDob,
      openKeyRuns: open.rows[0]?.n ?? 0,
      lastRevision: last ? { revision: last.revision, normalisationVersion: last.norm_version, publishAt: last.publish_at.toISOString() } : null,
      canStage: blockers.length === 0,
      blockers,
    };
  }

  async stage(by: string, input: StageInput): Promise<{ revision: number; candidates: number; publishAt: string }> {
    const { pool, clock } = this.deps;
    const publishAt = new Date(input.publishAt);
    return tx(pool, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1)', [STAGE_LOCK]);
      const now = clock.now();
      if (publishAt.getTime() <= now.getTime()) {
        throw new HttpError(422, 'publish time must be in the future', 'publish_time_past');
      }
      const norm = await client.query<{ version: number; candidates: number }>(
        `SELECT version, candidates FROM norm_versions ORDER BY version DESC LIMIT 1`,
      );
      const latest = norm.rows[0];
      if (!latest) {
        throw new HttpError(409, 'no normalisation has been announced yet', 'no_normalisation');
      }
      if (input.normalisationVersion !== undefined && input.normalisationVersion !== latest.version) {
        throw new HttpError(409, `only the latest normalisation (${latest.version}) can be staged`, 'stale_normalisation');
      }
      if (input.rebuildOf !== undefined) {
        const base = await client.query<{ norm_version: number }>(
          `SELECT norm_version FROM result_revisions WHERE revision = $1`,
          [input.rebuildOf],
        );
        const baseRow = base.rows[0];
        if (!baseRow) {
          throw new HttpError(404, `revision ${input.rebuildOf} does not exist`, 'no_such_revision');
        }
        if (baseRow.norm_version !== latest.version) {
          throw new HttpError(
            409,
            `revision ${input.rebuildOf} used normalisation ${baseRow.norm_version} but the latest is ${latest.version}, stage the latest one normally`,
            'rebuild_stale',
          );
        }
      }
      const open = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM revision_runs WHERE applied_at IS NULL`);
      if ((open.rows[0]?.n ?? 0) > 0) {
        throw new HttpError(409, `${open.rows[0]?.n} key revisions are not finished, so some sheets may not be scored against the final key`, 'key_revision_open');
      }
      const counts = await client.query<{ staged: number; missing: number }>(
        `SELECT count(*)::int AS staged, count(*) FILTER (WHERE a.applicant_id IS NULL)::int AS missing
         FROM staged_scores s LEFT JOIN applicants a ON a.applicant_id = s.applicant_id
         WHERE s.norm_version = $1`,
        [latest.version],
      );
      const staged = counts.rows[0]?.staged ?? 0;
      if (staged !== latest.candidates) {
        throw new HttpError(409, `${staged} of ${latest.candidates} candidate scores have arrived`, 'incomplete_staging');
      }
      if ((counts.rows[0]?.missing ?? 0) > 0) {
        throw new HttpError(409, `${counts.rows[0]?.missing} candidates have no date of birth on file`, 'missing_dob');
      }
      const prev = await client.query<{ revision: number; norm_version: number; publish_at: Date }>(
        `SELECT revision, norm_version, publish_at FROM result_revisions ORDER BY revision DESC LIMIT 1`,
      );
      const last = prev.rows[0];
      if (last && last.norm_version === latest.version && input.rebuildOf === undefined) {
        throw new HttpError(409, 'this normalisation is already staged as a revision', 'nothing_new');
      }
      if (last && publishAt.getTime() <= last.publish_at.getTime()) {
        throw new HttpError(422, 'publish time must be later than the previous revision', 'publish_time_order');
      }
      const revision = (last?.revision ?? 0) + 1;
      await client.query(
        `INSERT INTO result_revisions (revision, norm_version, publish_at, reason, created_by, created_at, candidates)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [revision, latest.version, publishAt, input.reason, by, now, latest.candidates],
      );
      const inserted = await client.query(
        `INSERT INTO results (revision, roll_no, applicant_id, shift, raw_quarters, wrong, normalised, merit_rank)
         SELECT $1, s.roll_no, s.applicant_id, s.shift, s.raw_quarters, s.wrong, s.normalised,
                rank() OVER (ORDER BY s.normalised DESC, s.wrong ASC, a.date_of_birth ASC)
         FROM staged_scores s JOIN applicants a ON a.applicant_id = s.applicant_id
         WHERE s.norm_version = $2`,
        [revision, latest.version],
      );
      if (inserted.rowCount !== latest.candidates) {
        throw new Error(`staged ${inserted.rowCount} rows but expected ${latest.candidates}`);
      }
      await addEvent(
        client,
        PRODUCER,
        {
          type: 'ResultsStaged',
          aggregateId: String(revision),
          payload: {
            revision,
            normalisationVersion: latest.version,
            candidates: latest.candidates,
            publishAt: publishAt.toISOString(),
            reason: input.reason,
            ...(input.rebuildOf === undefined ? {} : { rebuildOf: input.rebuildOf }),
          },
        },
        now,
      );
      return { revision, candidates: latest.candidates, publishAt: publishAt.toISOString() };
    });
  }

  async rebuildCheck(revision: number) {
    const { pool } = this.deps;
    const rev = await pool.query<{ norm_version: number }>(`SELECT norm_version FROM result_revisions WHERE revision = $1`, [revision]);
    const base = rev.rows[0];
    if (!base) {
      throw new HttpError(404, `revision ${revision} does not exist`, 'no_such_revision');
    }
    const started = Date.now();
    const params = [revision, base.norm_version];
    const compare = `
      FROM (
        SELECT s.roll_no, s.shift, s.raw_quarters, s.wrong, s.normalised,
               rank() OVER (ORDER BY s.normalised DESC, s.wrong ASC, a.date_of_birth ASC)::int AS merit_rank
        FROM staged_scores s JOIN applicants a ON a.applicant_id = s.applicant_id
        WHERE s.norm_version = $2
      ) r
      FULL JOIN (
        SELECT roll_no, shift, raw_quarters, wrong, normalised, merit_rank FROM results WHERE revision = $1
      ) x ON x.roll_no = r.roll_no
      WHERE r.roll_no IS NULL OR x.roll_no IS NULL
         OR r.merit_rank <> x.merit_rank OR r.normalised <> x.normalised OR r.wrong <> x.wrong
         OR r.raw_quarters <> x.raw_quarters OR r.shift <> x.shift`;
    const count = await pool.query<{ n: number }>(`SELECT count(*)::int AS n ${compare}`, params);
    const differences = await pool.query(
      `SELECT coalesce(x.roll_no, r.roll_no) AS "rollNo",
              x.merit_rank AS "storedRank", r.merit_rank AS "rebuiltRank",
              x.normalised::text AS "storedNormalised", r.normalised::text AS "rebuiltNormalised",
              x.wrong AS "storedWrong", r.wrong AS "rebuiltWrong"
       ${compare}
       ORDER BY coalesce(x.roll_no, r.roll_no) LIMIT 20`,
      params,
    );
    const totals = await pool.query<{ stored: number; rebuilt: number }>(
      `SELECT (SELECT count(*)::int FROM results WHERE revision = $1) AS stored,
              (SELECT count(*)::int FROM staged_scores s JOIN applicants a ON a.applicant_id = s.applicant_id
               WHERE s.norm_version = $2) AS rebuilt`,
      params,
    );
    const differenceCount = count.rows[0]?.n ?? 0;
    return {
      revision,
      normalisationVersion: base.norm_version,
      storedCandidates: totals.rows[0]?.stored ?? 0,
      rebuiltCandidates: totals.rows[0]?.rebuilt ?? 0,
      identical: differenceCount === 0,
      differenceCount,
      differences: differences.rows,
      tookMs: Date.now() - started,
    };
  }

  async currentRevision(client: Pool | Client = this.deps.pool, at?: Date) {
    const now = at ?? this.deps.clock.now();
    const res = await client.query<{ revision: number; publish_at: Date; candidates: number }>(
      `SELECT revision, publish_at, candidates FROM result_revisions WHERE publish_at <= $1 ORDER BY revision DESC LIMIT 1`,
      [now],
    );
    return res.rows[0] ?? null;
  }

  async lookup(rollNo: string, dob: string): Promise<LookupResult> {
    const { pool } = this.deps;
    const now = this.deps.clock.now();
    const res = await pool.query<{
      revision: number;
      publish_at: Date;
      candidates: number;
      reason: string;
      shift: number;
      raw_quarters: number;
      normalised: string;
      merit_rank: number;
      changes: { questionNo: number; fromVersion: number; toVersion: number; beforeQuarters: number; afterQuarters: number }[] | null;
      prev_revision: number | null;
      prev_publish_at: Date | null;
      prev_raw_quarters: number | null;
      prev_normalised: string | null;
      prev_rank: number | null;
    }>(
      `SELECT v.revision, v.publish_at, v.candidates, v.reason, r.shift, r.raw_quarters, r.normalised::text AS normalised, r.merit_rank,
              ss.changes,
              p.revision AS prev_revision, p.publish_at AS prev_publish_at, p.raw_quarters AS prev_raw_quarters,
              p.normalised::text AS prev_normalised, p.merit_rank AS prev_rank
       FROM (SELECT revision, publish_at, candidates, reason, norm_version FROM result_revisions
             WHERE publish_at <= $1 ORDER BY revision DESC LIMIT 1) v
       JOIN results r ON r.revision = v.revision AND r.roll_no = $2
       JOIN applicants a ON a.applicant_id = r.applicant_id AND a.date_of_birth = $3
       LEFT JOIN staged_scores ss ON ss.norm_version = v.norm_version AND ss.roll_no = r.roll_no
       LEFT JOIN LATERAL (
         SELECT pv.revision, pv.publish_at, pr.raw_quarters, pr.normalised, pr.merit_rank
         FROM result_revisions pv JOIN results pr ON pr.revision = pv.revision AND pr.roll_no = r.roll_no
         WHERE pv.revision < v.revision ORDER BY pv.revision DESC LIMIT 1
       ) p ON true`,
      [now, rollNo, dob],
    );
    const row = res.rows[0];
    if (row) {
      return {
        rollNo,
        shift: row.shift,
        rawMarks: quartersToMarks(row.raw_quarters),
        normalisedMarks: row.normalised,
        rank: row.merit_rank,
        outOf: row.candidates,
        revision: row.revision,
        publishedAt: row.publish_at.toISOString(),
        reason: row.reason,
        previous:
          row.prev_revision === null
            ? null
            : {
                revision: row.prev_revision,
                publishedAt: (row.prev_publish_at as Date).toISOString(),
                rawMarks: quartersToMarks(row.prev_raw_quarters as number),
                normalisedMarks: row.prev_normalised as string,
                rank: row.prev_rank as number,
              },
        changes: (row.changes ?? []).map((c) => ({
          questionNo: c.questionNo,
          fromKeyVersion: c.fromVersion,
          toKeyVersion: c.toVersion,
          before: quartersToMarks(c.beforeQuarters),
          after: quartersToMarks(c.afterQuarters),
        })),
      };
    }
    const current = await this.currentRevision(pool, now);
    if (!current) {
      throw new HttpError(404, 'results are not published yet', 'not_published');
    }
    throw new HttpError(404, 'no result for this roll number and date of birth', 'not_found');
  }

  async meritPage(revisionWanted: number | null, after: { rank: number; rollNo: string } | null, limit: number) {
    const { pool } = this.deps;
    const current = await this.currentRevision();
    if (!current) {
      throw new HttpError(404, 'results are not published yet', 'not_published');
    }
    const revision = revisionWanted ?? current.revision;
    if (revision > current.revision) {
      throw new HttpError(404, 'that revision is not published yet', 'not_published');
    }
    const res = await pool.query<{ roll_no: string; merit_rank: number; raw_quarters: number; normalised: string; shift: number }>(
      `SELECT roll_no, merit_rank, raw_quarters, normalised::text AS normalised, shift
       FROM results
       WHERE revision = $1 AND ($2::int IS NULL OR (merit_rank, roll_no) > ($2, $3))
       ORDER BY merit_rank, roll_no LIMIT $4`,
      [revision, after?.rank ?? null, after?.rollNo ?? '', limit],
    );
    const rows = res.rows.map((r) => ({
      rank: r.merit_rank,
      rollNo: r.roll_no,
      shift: r.shift,
      rawMarks: quartersToMarks(r.raw_quarters),
      normalisedMarks: r.normalised,
    }));
    const last = rows.at(-1);
    return {
      revision,
      rows,
      next: rows.length === limit && last ? `${last.rank}:${last.rollNo}` : null,
    };
  }

  async listRevisions() {
    const res = await this.deps.pool.query(
      `SELECT revision, norm_version AS "normalisationVersion", publish_at AS "publishAt", reason,
              created_by AS "createdBy", created_at AS "createdAt", candidates, announced_at AS "announcedAt"
       FROM result_revisions ORDER BY revision`,
    );
    return res.rows;
  }

  async candidateHistory(rollNo: string) {
    const res = await this.deps.pool.query(
      `SELECT r.revision, v.publish_at AS "publishAt", r.shift, r.raw_quarters AS "rawQuarters",
              r.normalised::text AS normalised, r.merit_rank AS rank
       FROM results r JOIN result_revisions v ON v.revision = r.revision
       WHERE r.roll_no = $1 ORDER BY r.revision`,
      [rollNo],
    );
    return res.rows.map((r: any) => ({
      revision: r.revision,
      publishAt: r.publishAt,
      published: new Date(r.publishAt).getTime() <= this.deps.clock.now().getTime(),
      shift: r.shift,
      rawMarks: quartersToMarks(r.rawQuarters),
      normalisedMarks: r.normalised,
      rank: r.rank,
    }));
  }

  async announceDue(): Promise<number> {
    const { pool, clock } = this.deps;
    return tx(pool, async (client) => {
      const now = clock.now();
      const due = await client.query<{ revision: number; norm_version: number; publish_at: Date; candidates: number; reason: string }>(
        `UPDATE result_revisions SET announced_at = $1
         WHERE announced_at IS NULL AND publish_at <= $1
         RETURNING revision, norm_version, publish_at, candidates, reason`,
        [now],
      );
      const rows = [...due.rows].sort((a, b) => a.revision - b.revision);
      for (const r of rows) {
        await addEvent(
          client,
          PRODUCER,
          {
            type: 'ResultsPublished',
            aggregateId: String(r.revision),
            payload: {
              revision: r.revision,
              normalisationVersion: r.norm_version,
              candidates: r.candidates,
              publishAt: r.publish_at.toISOString(),
              reason: r.reason,
              supersedes: r.revision > 1 ? r.revision - 1 : null,
            },
          },
          now,
        );
      }
      return rows.length;
    });
  }

  async audit(): Promise<ResultsAudit> {
    const { pool } = this.deps;
    const counts = await pool.query<{ revision: number }>(
      `SELECT v.revision FROM result_revisions v
       WHERE v.candidates <> (SELECT count(*) FROM results r WHERE r.revision = v.revision)`,
    );
    const ranks = await pool.query<{ revision: number }>(
      `SELECT DISTINCT r.revision FROM results r
       WHERE r.merit_rank <> 1 + (
         SELECT count(*) FROM results o
         WHERE o.revision = r.revision
           AND (o.normalised > r.normalised
                OR (o.normalised = r.normalised AND o.wrong < r.wrong)
                OR (o.normalised = r.normalised AND o.wrong = r.wrong
                    AND (SELECT date_of_birth FROM applicants WHERE applicant_id = o.applicant_id)
                      < (SELECT date_of_birth FROM applicants WHERE applicant_id = r.applicant_id))))
       LIMIT 20`,
    );
    const order = await pool.query<{ revision: number }>(
      `SELECT revision FROM (
         SELECT revision, publish_at, lag(publish_at) OVER (ORDER BY revision) AS prev FROM result_revisions
       ) t WHERE prev IS NOT NULL AND publish_at <= prev`,
    );
    const noEvent = await pool.query<{ revision: number }>(
      `SELECT v.revision FROM result_revisions v
       WHERE v.announced_at IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.type = 'ResultsPublished' AND o.aggregate_id = v.revision::text)`,
    );
    const twice = await pool.query<{ aggregate_id: string }>(
      `SELECT aggregate_id FROM outbox WHERE type = 'ResultsPublished' GROUP BY aggregate_id HAVING count(*) > 1`,
    );
    const open = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM revision_runs WHERE applied_at IS NULL`);
    const total = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM result_revisions`);
    const result: ResultsAudit = {
      ok: false,
      revisions: total.rows[0]?.n ?? 0,
      wrongRowCounts: counts.rows.map((r) => r.revision),
      rankMismatches: ranks.rows.map((r) => r.revision),
      revisionsOutOfOrder: order.rows.map((r) => r.revision),
      announcedWithoutEvent: noEvent.rows.map((r) => r.revision),
      announcedTwice: twice.rows.map((r) => Number(r.aggregate_id)),
      openKeyRuns: open.rows[0]?.n ?? 0,
    };
    result.ok =
      result.wrongRowCounts.length === 0 &&
      result.rankMismatches.length === 0 &&
      result.revisionsOutOfOrder.length === 0 &&
      result.announcedWithoutEvent.length === 0 &&
      result.announcedTwice.length === 0;
    return result;
  }

  startAnnouncer(pollMs: number): { stop(): Promise<void> } {
    let running = true;
    const { logger } = this.deps;
    const loop = (async () => {
      while (running) {
        try {
          await this.announceDue();
        } catch (err) {
          logger.error({ err }, 'announce failed');
        }
        await sleep(pollMs);
      }
    })();
    return {
      stop: async () => {
        running = false;
        await loop;
      },
    };
  }
}

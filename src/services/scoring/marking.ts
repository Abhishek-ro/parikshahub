import { z } from 'zod';
import type { Clock } from '../../common/clock.js';
import { tx, type Client, type Pool } from '../../common/db.js';
import { HttpError } from '../../common/http.js';
import type { Logger } from '../../common/logger.js';
import { addEvent } from '../../common/outbox.js';
import { currentTraceId, newTraceId } from '../../common/trace.js';
import { sleep } from '../../common/util.js';
import type { MarkConfig } from './config.js';
import { scoreAnswers, ScoreShapeError, type KeyRow } from './marks.js';
import { FORMULA_ID, normalisedMark, planNormalisation, decimalText, type ShiftSums } from './normalisation.js';
import type { Answer } from './sheetFormat.js';

export const PRODUCER = 'scoring';
const KEY_LOCK = 7010;
const NORMALISE_LOCK = 7003;

const EFFECTIVE = `(SELECT shift, max(version) AS version FROM key_shifts GROUP BY shift)`;

const optionSchema = z.enum(['A', 'B', 'C', 'D']);

export const initialKeySchema = z.object({
  reason: z.string().min(3).max(500),
  shifts: z
    .array(
      z.object({
        shift: z.number().int().min(1),
        answers: z.array(optionSchema).min(1).max(500),
      }),
    )
    .min(1),
});

export const revisionSchema = z.object({
  reason: z.string().min(5).max(500),
  changes: z
    .array(
      z
        .object({
          shift: z.number().int().min(1),
          question: z.number().int().min(1),
          answer: optionSchema.optional(),
          dropped: z.boolean().optional(),
        })
        .refine((c) => (c.dropped === true) !== (c.answer !== undefined), {
          message: 'give either an answer or dropped true, not both and not neither',
        }),
    )
    .min(1)
    .max(2000),
});

export type InitialKeyInput = z.infer<typeof initialKeySchema>;
export type RevisionInput = z.infer<typeof revisionSchema>;

interface RunRow {
  id: string;
  kind: string;
  key_version: number;
  shifts: number[];
  status: string;
  attempts: number;
}

type NormaliseOutcome =
  | { kind: 'blocked'; reason: string }
  | { kind: 'done'; version: number; reused: boolean };

export interface ScoringAudit {
  ok: boolean;
  normalisedScoreMismatches: string[];
  scoreIdentityViolations: string[];
  duplicateCandidateEvents: string[];
  scoresAgainstOlderKeyThanNewest: number;
  pendingScoring: number;
  openRuns: number;
  failedRuns: number;
  latestNormalisation: number | null;
  latestNormalisationCurrent: boolean | null;
}

export class MarkService {
  private readonly keyCache = new Map<string, KeyRow[]>();
  private processedHere = 0;

  constructor(
    private readonly deps: { pool: Pool; clock: Clock; logger: Logger; config: MarkConfig },
  ) {}

  async createInitialKey(by: string, input: InitialKeyInput): Promise<{ version: number; runId: string }> {
    const { pool, clock } = this.deps;
    const shifts = new Set(input.shifts.map((s) => s.shift));
    if (shifts.size !== input.shifts.length) {
      throw new HttpError(422, 'a shift appears twice', 'duplicate_shift');
    }
    return tx(pool, async (client) => {
      const now = clock.now();
      await client.query('SELECT pg_advisory_xact_lock($1)', [KEY_LOCK]);
      const existing = await client.query('SELECT 1 FROM key_versions LIMIT 1');
      if (existing.rowCount) {
        throw new HttpError(409, 'an answer key already exists, send a revision instead', 'key_exists');
      }
      await client.query(
        `INSERT INTO key_versions (version, kind, reason, created_by, created_at) VALUES (1, 'INITIAL', $1, $2, $3)`,
        [input.reason, by, now],
      );
      for (const s of input.shifts) {
        await this.insertShiftKey(
          client,
          1,
          s.shift,
          s.answers.map((answer) => ({ answer, dropped: false })),
        );
      }
      const runId = await this.createRun(client, 'KEY_REVISION', 1, [...shifts].sort((a, b) => a - b));
      await addEvent(
        client,
        PRODUCER,
        {
          type: 'KeyVersionPublished',
          aggregateId: '1',
          payload: { version: 1, kind: 'INITIAL', reason: input.reason, shifts: [...shifts], runId },
        },
        now,
      );
      return { version: 1, runId };
    });
  }

  async createRevision(
    by: string,
    input: RevisionInput,
  ): Promise<{ version: number; shifts: number[]; runId: string }> {
    const { pool, clock } = this.deps;
    const seen = new Set<string>();
    for (const c of input.changes) {
      const id = `${c.shift}:${c.question}`;
      if (seen.has(id)) {
        throw new HttpError(422, `question ${c.question} of shift ${c.shift} is changed twice`, 'duplicate_change');
      }
      seen.add(id);
    }
    return tx(pool, async (client) => {
      const now = clock.now();
      await client.query('SELECT pg_advisory_xact_lock($1)', [KEY_LOCK]);
      const latest = await client.query<{ v: number | null }>('SELECT max(version) AS v FROM key_versions');
      const current = latest.rows[0]?.v;
      if (!current) {
        throw new HttpError(409, 'no initial answer key yet', 'no_initial_key');
      }
      const next = current + 1;
      const eff = await client.query<{ shift: number; version: number }>(
        `SELECT shift, version FROM ${EFFECTIVE} eff`,
      );
      const effective = new Map(eff.rows.map((r) => [r.shift, r.version]));
      const byShift = new Map<number, RevisionInput['changes']>();
      for (const c of input.changes) {
        if (!effective.has(c.shift)) {
          throw new HttpError(422, `shift ${c.shift} has no answer key`, 'unknown_shift');
        }
        byShift.set(c.shift, [...(byShift.get(c.shift) ?? []), c]);
      }
      const changedRows = new Map<number, KeyRow[]>();
      for (const [shift, changes] of byShift) {
        const rows = (await this.loadKey(client, shift, effective.get(shift) as number)).map((r) => ({ ...r }));
        let changed = false;
        for (const c of changes) {
          const row = rows[c.question - 1];
          if (!row) {
            throw new HttpError(422, `shift ${shift} has no question ${c.question}`, 'unknown_question');
          }
          const target: KeyRow = c.dropped ? { answer: null, dropped: true } : { answer: c.answer ?? null, dropped: false };
          if (row.answer !== target.answer || row.dropped !== target.dropped) {
            rows[c.question - 1] = target;
            changed = true;
          }
        }
        if (changed) {
          changedRows.set(shift, rows);
        }
      }
      if (changedRows.size === 0) {
        throw new HttpError(422, 'none of these changes differ from the current key', 'no_change');
      }
      await client.query(
        `INSERT INTO key_versions (version, kind, reason, created_by, created_at) VALUES ($1, 'REVISION', $2, $3, $4)`,
        [next, input.reason, by, now],
      );
      const shifts = [...changedRows.keys()].sort((a, b) => a - b);
      for (const shift of shifts) {
        await this.insertShiftKey(client, next, shift, changedRows.get(shift) as KeyRow[]);
      }
      const runId = await this.createRun(client, 'KEY_REVISION', next, shifts);
      await addEvent(
        client,
        PRODUCER,
        {
          type: 'KeyVersionPublished',
          aggregateId: String(next),
          payload: { version: next, kind: 'REVISION', reason: input.reason, shifts, runId },
        },
        now,
      );
      return { version: next, shifts, runId };
    });
  }

  async requestRefresh(): Promise<{ runId: string }> {
    const { pool } = this.deps;
    return tx(pool, async (client) => {
      const keys = await client.query<{ v: number | null }>('SELECT max(version) AS v FROM key_versions');
      const version = keys.rows[0]?.v;
      if (!version) {
        throw new HttpError(409, 'no answer key yet', 'no_initial_key');
      }
      const shifts = await client.query<{ shift: number }>('SELECT DISTINCT shift FROM key_shifts ORDER BY shift');
      const runId = await this.createRun(client, 'REFRESH', version, shifts.rows.map((r) => r.shift));
      return { runId };
    });
  }

  private async createRun(client: Client, kind: string, keyVersion: number, shifts: number[]): Promise<string> {
    const res = await client.query<{ id: string }>(
      `INSERT INTO revision_runs (kind, key_version, shifts) VALUES ($1, $2, $3) RETURNING id`,
      [kind, keyVersion, JSON.stringify(shifts)],
    );
    return (res.rows[0] as { id: string }).id;
  }

  private async insertShiftKey(client: Client, version: number, shift: number, rows: KeyRow[]): Promise<void> {
    await client.query(`INSERT INTO key_shifts (version, shift, question_count) VALUES ($1, $2, $3)`, [
      version,
      shift,
      rows.length,
    ]);
    await client.query(
      `INSERT INTO answer_keys (version, shift, question_no, answer, dropped)
       SELECT $1, $2, q.n, q.answer, q.dropped
       FROM unnest($3::int[], $4::text[], $5::boolean[]) AS q(n, answer, dropped)`,
      [version, shift, rows.map((_, i) => i + 1), rows.map((r) => r.answer), rows.map((r) => r.dropped)],
    );
  }

  private async loadKey(client: Client | Pool, shift: number, version: number): Promise<KeyRow[]> {
    const id = `${shift}:${version}`;
    const cached = this.keyCache.get(id);
    if (cached) {
      return cached;
    }
    const res = await client.query<{ answer: 'A' | 'B' | 'C' | 'D' | null; dropped: boolean }>(
      `SELECT answer, dropped FROM answer_keys WHERE version = $1 AND shift = $2 ORDER BY question_no`,
      [version, shift],
    );
    const rows = res.rows.map((r) => ({ answer: r.answer, dropped: r.dropped }));
    this.keyCache.set(id, rows);
    return rows;
  }

  async scoreBatch(): Promise<number> {
    const { pool, clock, config } = this.deps;
    const scored = await tx(pool, async (client) => {
      const now = clock.now();
      const pick = await client.query<{ id: string; shift: number; answers: Answer[]; key_version: number }>(
        `SELECT s.id, s.shift, s.answers, eff.version AS key_version
         FROM sheets s JOIN ${EFFECTIVE} eff ON eff.shift = s.shift
         WHERE s.status = 'READ'
           AND NOT EXISTS (SELECT 1 FROM scores sc WHERE sc.sheet_id = s.id AND sc.key_version = eff.version)
           AND NOT EXISTS (SELECT 1 FROM score_failures f WHERE f.sheet_id = s.id AND f.key_version = eff.version)
         ORDER BY s.id LIMIT $1 FOR UPDATE OF s SKIP LOCKED`,
        [config.batchSize],
      );
      if (pick.rows.length === 0) {
        return 0;
      }
      const good: {
        id: string;
        shift: number;
        version: number;
        result: ReturnType<typeof scoreAnswers>;
      }[] = [];
      const failed: { id: string; version: number; reason: string }[] = [];
      for (const row of pick.rows) {
        const key = await this.loadKey(client, row.shift, row.key_version);
        try {
          good.push({ id: row.id, shift: row.shift, version: row.key_version, result: scoreAnswers(row.answers, key) });
        } catch (err) {
          if (!(err instanceof ScoreShapeError)) {
            throw err;
          }
          failed.push({ id: row.id, version: row.key_version, reason: err.message });
        }
      }

      let insertedIds = new Set<string>();
      if (good.length > 0) {
        const inserted = await client.query<{ sheet_id: string }>(
          `INSERT INTO scores (sheet_id, key_version, shift, quarters, correct, wrong, blank, dropped, awards, created_at)
           SELECT * FROM unnest($1::uuid[], $2::int[], $3::int[], $4::int[], $5::int[], $6::int[], $7::int[], $8::int[], $9::jsonb[], $10::timestamptz[])
           ON CONFLICT (sheet_id, key_version) DO NOTHING RETURNING sheet_id`,
          [
            good.map((g) => g.id),
            good.map((g) => g.version),
            good.map((g) => g.shift),
            good.map((g) => g.result.quarters),
            good.map((g) => g.result.correct),
            good.map((g) => g.result.wrong),
            good.map((g) => g.result.blank),
            good.map((g) => g.result.dropped),
            good.map((g) => JSON.stringify(g.result.awards)),
            good.map(() => now),
          ],
        );
        insertedIds = new Set(inserted.rows.map((r) => r.sheet_id));
        const fresh = good.filter((g) => insertedIds.has(g.id));
        if (fresh.length > 0) {
          const previous = await client.query<{ sheet_id: string; key_version: number; awards: number[] }>(
            `SELECT sheet_id, key_version, awards FROM scores WHERE sheet_id = ANY($1::uuid[])`,
            [fresh.map((g) => g.id)],
          );
          const rows: { sheet: string; to: number; q: number; from: number; before: number; after: number }[] = [];
          for (const g of fresh) {
            let prior: { key_version: number; awards: number[] } | undefined;
            for (const p of previous.rows) {
              if (p.sheet_id === g.id && p.key_version < g.version && (!prior || p.key_version > prior.key_version)) {
                prior = p;
              }
            }
            if (!prior) {
              continue;
            }
            g.result.awards.forEach((after, i) => {
              const before = prior?.awards[i];
              if (before !== undefined && before !== after) {
                rows.push({ sheet: g.id, to: g.version, q: i + 1, from: (prior as { key_version: number }).key_version, before, after });
              }
            });
          }
          if (rows.length > 0) {
            await client.query(
              `INSERT INTO score_changes (sheet_id, to_version, question_no, from_version, before_quarters, after_quarters)
               SELECT * FROM unnest($1::uuid[], $2::int[], $3::int[], $4::int[], $5::int[], $6::int[])`,
              [
                rows.map((r) => r.sheet),
                rows.map((r) => r.to),
                rows.map((r) => r.q),
                rows.map((r) => r.from),
                rows.map((r) => r.before),
                rows.map((r) => r.after),
              ],
            );
          }
        }
      }
      for (const f of failed) {
        await client.query(
          `INSERT INTO score_failures (sheet_id, key_version, reason, created_at) VALUES ($1, $2, $3, $4)
           ON CONFLICT DO NOTHING`,
          [f.id, f.version, f.reason, now],
        );
        await addEvent(
          client,
          PRODUCER,
          {
            type: 'SheetScoringFailed',
            aggregateId: f.id,
            payload: { sheetId: f.id, keyVersion: f.version, reason: f.reason },
          },
          now,
        );
      }
      return insertedIds.size + failed.length;
    });
    if (scored > 0) {
      this.processedHere += scored;
      const limit = config.crashAfter;
      if (limit !== null && this.processedHere >= limit) {
        process.kill(process.pid, 'SIGKILL');
      }
    }
    return scored;
  }

  async scoreAll(): Promise<number> {
    let total = 0;
    for (;;) {
      const n = await this.scoreBatch();
      if (n === 0) {
        return total;
      }
      total += n;
    }
  }

  async advanceRuns(): Promise<number> {
    const { pool, logger, config } = this.deps;
    const runs = await pool.query<RunRow>(
      `SELECT id, kind, key_version, shifts, status, attempts FROM revision_runs
       WHERE status IN ('RESCORING', 'WAITING_FOR_SHEETS') ORDER BY created_at`,
    );
    for (const run of runs.rows) {
      try {
        await this.advanceRun(run);
      } catch (err) {
        logger.error({ err, runId: run.id }, 'could not advance revision run');
        const failed = await pool.query<{ attempts: number }>(
          `UPDATE revision_runs SET attempts = attempts + 1, last_error = $2 WHERE id = $1 RETURNING attempts`,
          [run.id, String((err as Error).message ?? err)],
        );
        if ((failed.rows[0]?.attempts ?? 0) >= config.maxRunAttempts) {
          await tx(pool, async (client) => {
            const now = this.deps.clock.now();
            const res = await client.query(
              `UPDATE revision_runs SET status = 'FAILED', finished_at = $2 WHERE id = $1 AND status <> 'DONE'`,
              [run.id, now],
            );
            if (res.rowCount) {
              await addEvent(
                client,
                PRODUCER,
                { type: 'RevisionRunFailed', aggregateId: run.id, payload: { runId: run.id, keyVersion: run.key_version } },
                now,
              );
            }
          });
        }
      }
    }
    return runs.rows.length;
  }

  private async setRunStatus(runId: string, status: string, detail: string | null): Promise<void> {
    await this.deps.pool.query(
      `UPDATE revision_runs SET status = $2, detail = $3
       WHERE id = $1 AND status <> 'DONE' AND (status <> $2 OR detail IS DISTINCT FROM $3)`,
      [runId, status, detail],
    );
  }

  async advanceRun(run: RunRow): Promise<'RESCORING' | 'WAITING_FOR_SHEETS' | 'DONE'> {
    const { pool, clock } = this.deps;
    const remaining = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM sheets s JOIN ${EFFECTIVE} eff ON eff.shift = s.shift
       WHERE s.status = 'READ' AND s.shift = ANY($1::int[])
         AND NOT EXISTS (SELECT 1 FROM scores sc WHERE sc.sheet_id = s.id AND sc.key_version = eff.version)
         AND NOT EXISTS (SELECT 1 FROM score_failures f WHERE f.sheet_id = s.id AND f.key_version = eff.version)`,
      [run.shifts],
    );
    const left = remaining.rows[0]?.n ?? 0;
    if (left > 0) {
      await this.setRunStatus(run.id, 'RESCORING', `${left} sheets still to score`);
      return 'RESCORING';
    }
    const outcome = await this.normalise();
    if (outcome.kind === 'blocked') {
      await this.setRunStatus(run.id, 'WAITING_FOR_SHEETS', outcome.reason);
      return 'WAITING_FOR_SHEETS';
    }
    await tx(pool, async (client) => {
      const now = clock.now();
      const res = await client.query(
        `UPDATE revision_runs SET status = 'DONE', normalisation_version = $2, detail = NULL, finished_at = $3
         WHERE id = $1 AND status <> 'DONE'`,
        [run.id, outcome.version, now],
      );
      if (res.rowCount) {
        await addEvent(
          client,
          PRODUCER,
          {
            type: 'KeyRevisionApplied',
            aggregateId: String(run.key_version),
            payload: { runId: run.id, kind: run.kind, keyVersion: run.key_version, normalisationVersion: outcome.version },
          },
          now,
        );
      }
    });
    return 'DONE';
  }

  async normalise(): Promise<NormaliseOutcome> {
    const client = await this.deps.pool.connect();
    try {
      await client.query('SELECT pg_advisory_lock($1)', [NORMALISE_LOCK]);
      try {
        await client.query('BEGIN');
        await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
        try {
          const outcome = await this.normaliseInTx(client);
          await client.query('COMMIT');
          return outcome;
        } catch (err) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw err;
        }
      } finally {
        await client.query('SELECT pg_advisory_unlock($1)', [NORMALISE_LOCK]).catch(() => undefined);
      }
    } finally {
      client.release();
    }
  }

  private async normaliseInTx(client: Client): Promise<NormaliseOutcome> {
    const now = this.deps.clock.now();
    const blockers = await client.query<{
      open_sheets: number;
      no_key: number;
      unscored: number;
      failed: number;
      readable: number;
    }>(
      `SELECT
         (SELECT count(*)::int FROM sheets WHERE status IN ('RECEIVED', 'REVIEW', 'QUARANTINED')) AS open_sheets,
         (SELECT count(*)::int FROM sheets s LEFT JOIN ${EFFECTIVE} eff ON eff.shift = s.shift
            WHERE s.status = 'READ' AND eff.version IS NULL) AS no_key,
         (SELECT count(*)::int FROM sheets s JOIN ${EFFECTIVE} eff ON eff.shift = s.shift
            WHERE s.status = 'READ'
              AND NOT EXISTS (SELECT 1 FROM scores sc WHERE sc.sheet_id = s.id AND sc.key_version = eff.version)
              AND NOT EXISTS (SELECT 1 FROM score_failures f WHERE f.sheet_id = s.id AND f.key_version = eff.version)) AS unscored,
         (SELECT count(*)::int FROM sheets s JOIN ${EFFECTIVE} eff ON eff.shift = s.shift
            WHERE s.status = 'READ'
              AND NOT EXISTS (SELECT 1 FROM scores sc WHERE sc.sheet_id = s.id AND sc.key_version = eff.version)
              AND EXISTS (SELECT 1 FROM score_failures f WHERE f.sheet_id = s.id AND f.key_version = eff.version)) AS failed,
         (SELECT count(*)::int FROM sheets WHERE status = 'READ') AS readable`,
    );
    const b = blockers.rows[0] as {
      open_sheets: number;
      no_key: number;
      unscored: number;
      failed: number;
      readable: number;
    };
    const reasons: string[] = [];
    if (b.open_sheets > 0) {
      reasons.push(`${b.open_sheets} sheets are unread, in review or quarantined`);
    }
    if (b.no_key > 0) {
      reasons.push(`${b.no_key} read sheets are in a shift with no answer key`);
    }
    if (b.unscored > 0) {
      reasons.push(`${b.unscored} read sheets are not scored yet`);
    }
    if (b.failed > 0) {
      reasons.push(`${b.failed} sheets could not be scored`);
    }
    if (b.readable === 0) {
      reasons.push('there are no read sheets');
    }
    if (reasons.length > 0) {
      return { kind: 'blocked', reason: reasons.join('; ') };
    }

    const latestFrom = `
      FROM sheets s
      JOIN ${EFFECTIVE} eff ON eff.shift = s.shift
      JOIN scores sc ON sc.sheet_id = s.id AND sc.key_version = eff.version`;
    const latestScores = `${latestFrom} WHERE s.status = 'READ'`;
    const hash = await client.query<{ h: string }>(
      `SELECT encode(sha256(convert_to($1 || COALESCE(string_agg(
         sc.sheet_id::text || ':' || sc.shift || ':' || sc.key_version || ':' || sc.quarters, ',' ORDER BY sc.sheet_id), ''),
         'UTF8')), 'hex') AS h ${latestScores}`,
      [`${FORMULA_ID}|`],
    );
    const inputsHash = (hash.rows[0] as { h: string }).h;
    const last = await client.query<{ version: number; inputs_hash: string }>(
      `SELECT version, inputs_hash FROM normalisation_versions ORDER BY version DESC LIMIT 1`,
    );
    if (last.rows[0]?.inputs_hash === inputsHash) {
      return { kind: 'done', version: last.rows[0].version, reused: true };
    }

    const sums = await client.query<{ shift: number; n: number; sq: string; ssq: string }>(
      `SELECT sc.shift, count(*)::int AS n, sum(sc.quarters)::text AS sq, sum(sc.quarters::bigint * sc.quarters)::text AS ssq
       ${latestScores} GROUP BY sc.shift ORDER BY sc.shift`,
    );
    const plan = planNormalisation(
      sums.rows.map<ShiftSums>((r) => ({ shift: r.shift, n: r.n, sumQuarters: BigInt(r.sq), sumSquares: BigInt(r.ssq) })),
    );
    const pairs = await client.query<{ shift: number; quarters: number }>(
      `SELECT DISTINCT sc.shift, sc.quarters ${latestScores} ORDER BY sc.shift, sc.quarters`,
    );
    const effective = await client.query<{ shift: number; version: number }>(
      `SELECT shift, version FROM ${EFFECTIVE} eff ORDER BY shift`,
    );
    const nextVersion =
      ((await client.query<{ v: number | null }>('SELECT max(version) AS v FROM normalisation_versions')).rows[0]?.v ?? 0) + 1;

    await client.query(
      `INSERT INTO normalisation_versions (version, formula, inputs_hash, key_versions, candidates, overall_mean, overall_sd, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        nextVersion,
        FORMULA_ID,
        inputsHash,
        JSON.stringify(Object.fromEntries(effective.rows.map((r) => [String(r.shift), r.version]))),
        b.readable,
        decimalText(plan.overall.mean),
        decimalText(plan.overall.sd),
        now,
      ],
    );
    for (const [shift, m] of plan.shifts) {
      await client.query(
        `INSERT INTO shift_stats (norm_version, shift, candidates, mean, sd) VALUES ($1, $2, $3, $4, $5)`,
        [nextVersion, shift, m.n, decimalText(m.mean), decimalText(m.sd)],
      );
    }
    const marks = pairs.rows.map((p) => normalisedMark(plan, p.shift, p.quarters));
    const inserted = await client.query(
      `INSERT INTO normalised_scores (norm_version, sheet_id, roll_no, shift, key_version, raw_quarters, normalised)
       SELECT $1, sc.sheet_id, s.roll_no, sc.shift, sc.key_version, sc.quarters, m.norm
       ${latestFrom}
       JOIN unnest($2::int[], $3::int[], $4::numeric[]) AS m(shift, quarters, norm)
         ON m.shift = sc.shift AND m.quarters = sc.quarters
       WHERE s.status = 'READ'`,
      [nextVersion, pairs.rows.map((p) => p.shift), pairs.rows.map((p) => p.quarters), marks],
    );
    if (inserted.rowCount !== b.readable) {
      throw new Error(`normalised ${inserted.rowCount} sheets but ${b.readable} were readable`);
    }
    await client.query(
      `INSERT INTO outbox (event_id, type, version, aggregate_id, trace_id, occurred_at, payload)
       SELECT gen_random_uuid(), 'CandidateScored', 1, ns.roll_no, $2, $3,
              jsonb_build_object(
                'rollNo', ns.roll_no,
                'applicantId', c.applicant_id,
                'shift', ns.shift,
                'sheetId', ns.sheet_id,
                'keyVersion', ns.key_version,
                'normalisationVersion', ns.norm_version,
                'rawMarks', to_char(ns.raw_quarters / 4.0, 'FM9990.00'),
                'rawQuarters', ns.raw_quarters,
                'wrongAnswers', sc.wrong,
                'normalisedMarks', ns.normalised::text,
                'changes', COALESCE((
                  SELECT jsonb_agg(jsonb_build_object(
                           'questionNo', ch.question_no,
                           'fromVersion', ch.from_version,
                           'toVersion', ch.to_version,
                           'beforeQuarters', ch.before_quarters,
                           'afterQuarters', ch.after_quarters) ORDER BY ch.to_version, ch.question_no)
                  FROM score_changes ch
                  WHERE ch.sheet_id = ns.sheet_id AND ch.to_version <= ns.key_version), '[]'::jsonb))
       FROM normalised_scores ns
       JOIN scores sc ON sc.sheet_id = ns.sheet_id AND sc.key_version = ns.key_version
       LEFT JOIN candidates c ON c.roll_no = ns.roll_no
       WHERE ns.norm_version = $1`,
      [nextVersion, currentTraceId() ?? newTraceId(), now],
    );
    await addEvent(
      client,
      PRODUCER,
      {
        type: 'NormalisationCompleted',
        aggregateId: String(nextVersion),
        payload: {
          version: nextVersion,
          formula: FORMULA_ID,
          candidates: b.readable,
          overallMean: decimalText(plan.overall.mean),
          overallSd: decimalText(plan.overall.sd),
          keyVersions: Object.fromEntries(effective.rows.map((r) => [String(r.shift), r.version])),
        },
      },
      now,
    );
    return { kind: 'done', version: nextVersion, reused: false };
  }

  async rejectSheet(sheetId: string, by: string, reason: string) {
    const { pool, clock } = this.deps;
    return tx(pool, async (client) => {
      const now = clock.now();
      const found = await client.query<{ status: string; can_reject: boolean }>(
        `SELECT s.status,
                (s.status = 'QUARANTINED'
                 OR (s.status = 'READ' AND EXISTS (
                      SELECT 1 FROM score_failures f JOIN ${EFFECTIVE} eff ON eff.shift = s.shift AND eff.version = f.key_version
                      WHERE f.sheet_id = s.id))) AS can_reject
         FROM sheets s WHERE s.id = $1 FOR UPDATE`,
        [sheetId],
      );
      const row = found.rows[0];
      if (!row) {
        throw new HttpError(404, 'sheet not found', 'not_found');
      }
      if (!row.can_reject) {
        throw new HttpError(409, 'only quarantined sheets or sheets that cannot be scored can be rejected here', 'not_rejectable');
      }
      await client.query(`UPDATE sheets SET status = 'REJECTED' WHERE id = $1`, [sheetId]);
      await addEvent(
        client,
        PRODUCER,
        { type: 'SheetRejected', aggregateId: sheetId, payload: { sheetId, reason, rejectedBy: by } },
        now,
      );
      return { sheetId, previousStatus: row.status };
    });
  }

  async listKeys() {
    const res = await this.deps.pool.query(
      `SELECT v.version, v.kind, v.reason, v.created_by AS "createdBy", v.created_at AS "createdAt",
              COALESCE(array_agg(k.shift ORDER BY k.shift), '{}') AS shifts
       FROM key_versions v LEFT JOIN key_shifts k ON k.version = v.version
       GROUP BY v.version ORDER BY v.version`,
    );
    return res.rows;
  }

  async listRuns() {
    const res = await this.deps.pool.query(
      `SELECT id, kind, key_version AS "keyVersion", shifts, status, detail,
              normalisation_version AS "normalisationVersion", attempts, last_error AS "lastError",
              created_at AS "createdAt", finished_at AS "finishedAt"
       FROM revision_runs ORDER BY created_at`,
    );
    return res.rows;
  }

  async latestNormalisation() {
    const nv = await this.deps.pool.query(
      `SELECT version, formula, key_versions AS "keyVersions", candidates,
              overall_mean::text AS "overallMean", overall_sd::text AS "overallSd", created_at AS "createdAt"
       FROM normalisation_versions ORDER BY version DESC LIMIT 1`,
    );
    const row = nv.rows[0];
    if (!row) {
      throw new HttpError(404, 'no normalisation yet', 'not_found');
    }
    const stats = await this.deps.pool.query(
      `SELECT shift, candidates, mean::text AS mean, sd::text AS sd FROM shift_stats WHERE norm_version = $1 ORDER BY shift`,
      [row.version],
    );
    return { ...row, shifts: stats.rows };
  }

  async sheetScores(sheetId: string) {
    const scores = await this.deps.pool.query(
      `SELECT key_version AS "keyVersion", shift, quarters, correct, wrong, blank, dropped, created_at AS "createdAt"
       FROM scores WHERE sheet_id = $1 ORDER BY key_version`,
      [sheetId],
    );
    const changes = await this.deps.pool.query(
      `SELECT from_version AS "fromVersion", to_version AS "toVersion", question_no AS "questionNo",
              before_quarters AS "beforeQuarters", after_quarters AS "afterQuarters"
       FROM score_changes WHERE sheet_id = $1 ORDER BY to_version, question_no`,
      [sheetId],
    );
    const normalised = await this.deps.pool.query(
      `SELECT norm_version AS "normalisationVersion", key_version AS "keyVersion", raw_quarters AS "rawQuarters",
              normalised::text AS normalised
       FROM normalised_scores WHERE sheet_id = $1 ORDER BY norm_version`,
      [sheetId],
    );
    return { sheetId, scores: scores.rows, changes: changes.rows, normalised: normalised.rows };
  }

  async audit(): Promise<ScoringAudit> {
    const { pool } = this.deps;
    const mismatches = await pool.query<{ sheet_id: string }>(
      `SELECT ns.sheet_id FROM normalised_scores ns
       JOIN scores sc ON sc.sheet_id = ns.sheet_id AND sc.key_version = ns.key_version
       WHERE ns.raw_quarters <> sc.quarters LIMIT 100`,
    );
    const identity = await pool.query<{ sheet_id: string }>(
      `SELECT sheet_id FROM scores WHERE quarters <> 4 * correct - wrong + 4 * dropped LIMIT 100`,
    );
    const dupes = await pool.query<{ aggregate_id: string }>(
      `SELECT aggregate_id FROM outbox WHERE type = 'CandidateScored'
       GROUP BY aggregate_id, payload->>'normalisationVersion' HAVING count(*) > 1 LIMIT 100`,
    );
    const older = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM (
         SELECT DISTINCT ON (sc.sheet_id) sc.sheet_id, sc.key_version, eff.version AS eff_version
         FROM scores sc JOIN ${EFFECTIVE} eff ON eff.shift = sc.shift
         ORDER BY sc.sheet_id, sc.key_version DESC
       ) latest WHERE latest.key_version > latest.eff_version`,
    );
    const pending = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM sheets s JOIN ${EFFECTIVE} eff ON eff.shift = s.shift
       WHERE s.status = 'READ'
         AND NOT EXISTS (SELECT 1 FROM scores sc WHERE sc.sheet_id = s.id AND sc.key_version = eff.version)
         AND NOT EXISTS (SELECT 1 FROM score_failures f WHERE f.sheet_id = s.id AND f.key_version = eff.version)`,
    );
    const runs = await pool.query<{ open: number; failed: number }>(
      `SELECT count(*) FILTER (WHERE status <> 'DONE')::int AS open, count(*) FILTER (WHERE status = 'FAILED')::int AS failed
       FROM revision_runs`,
    );
    const latest = await pool.query<{ version: number; inputs_hash: string; candidates: number }>(
      `SELECT version, inputs_hash, candidates FROM normalisation_versions ORDER BY version DESC LIMIT 1`,
    );
    let current: boolean | null = null;
    const last = latest.rows[0];
    if (last) {
      const hash = await pool.query<{ h: string }>(
        `SELECT encode(sha256(convert_to($1 || COALESCE(string_agg(
           sc.sheet_id::text || ':' || sc.shift || ':' || sc.key_version || ':' || sc.quarters, ',' ORDER BY sc.sheet_id), ''),
           'UTF8')), 'hex') AS h
         FROM sheets s JOIN ${EFFECTIVE} eff ON eff.shift = s.shift
         JOIN scores sc ON sc.sheet_id = s.id AND sc.key_version = eff.version
         WHERE s.status = 'READ'`,
        [`${FORMULA_ID}|`],
      );
      const readable = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM sheets WHERE status = 'READ'`);
      current = hash.rows[0]?.h === last.inputs_hash && readable.rows[0]?.n === last.candidates;
    }
    const result: ScoringAudit = {
      ok: false,
      normalisedScoreMismatches: mismatches.rows.map((r) => r.sheet_id),
      scoreIdentityViolations: identity.rows.map((r) => r.sheet_id),
      duplicateCandidateEvents: dupes.rows.map((r) => r.aggregate_id),
      scoresAgainstOlderKeyThanNewest: older.rows[0]?.n ?? 0,
      pendingScoring: pending.rows[0]?.n ?? 0,
      openRuns: runs.rows[0]?.open ?? 0,
      failedRuns: runs.rows[0]?.failed ?? 0,
      latestNormalisation: last?.version ?? null,
      latestNormalisationCurrent: current,
    };
    result.ok =
      result.normalisedScoreMismatches.length === 0 &&
      result.scoreIdentityViolations.length === 0 &&
      result.duplicateCandidateEvents.length === 0 &&
      result.scoresAgainstOlderKeyThanNewest === 0;
    return result;
  }

  startLoops(): { stop(): Promise<void> } {
    const { config, logger } = this.deps;
    let running = true;
    const lanes = Array.from({ length: config.lanes }, async () => {
      while (running) {
        try {
          const n = await this.scoreBatch();
          if (n === 0) {
            await sleep(config.pollMs);
          }
        } catch (err) {
          logger.error({ err }, 'scoring batch failed');
          await sleep(1000);
        }
      }
    });
    const driver = (async () => {
      while (running) {
        try {
          await this.advanceRuns();
        } catch (err) {
          logger.error({ err }, 'revision driver failed');
        }
        await sleep(config.runPollMs);
      }
    })();
    return {
      stop: async () => {
        running = false;
        await Promise.all([...lanes, driver]);
      },
    };
  }
}

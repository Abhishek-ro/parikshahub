import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Decimal } from 'decimal.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { FsObjectStore } from '../../src/common/objectStore.js';
import { redisUrl } from '../../src/common/services.js';
import { sleep } from '../../src/common/util.js';
import { encodeSheet, type Mark } from '../../src/services/scoring/sheetFormat.js';
import { rollOf, startScoringHarness, type ScoringHarness } from '../helpers/scoringHarness.js';
import { scoringTestDbUrl } from '../setup/env.js';

type Ans = string | null;

const KEY: string[] = ['A', 'B', 'C', 'D', 'A', 'B', 'C', 'D', 'A', 'B'];
const ALL_RIGHT: Ans[] = [...KEY];
const ALL_WRONG: Ans[] = ['B', 'C', 'D', 'A', 'B', 'C', 'D', 'A', 'B', 'C'];

let dir: string;
let store: FsObjectStore;
let h: ScoringHarness;
let closers: (() => Promise<void>)[] = [];
let batchId = '';
let sheetNo = 0;

const D = Decimal.clone({ precision: 50, rounding: Decimal.ROUND_HALF_UP });

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function rawQuarters(answers: Ans[], key: Ans[], dropped: number[] = []): number {
  let q = 0;
  answers.forEach((a, i) => {
    if (dropped.includes(i + 1)) {
      q += 4;
    } else if (a === null) {
      q += 0;
    } else if (a === key[i]) {
      q += 4;
    } else {
      q -= 1;
    }
  });
  return q;
}

function referenceNormalise(rows: { roll: string; shift: number; quarters: number }[]): Map<string, string> {
  const stats = (values: Decimal[]) => {
    const n = new D(values.length);
    const mean = values.reduce((a, b) => a.plus(b), new D(0)).div(n);
    const variance = values.reduce((a, b) => a.plus(b.minus(mean).pow(2)), new D(0)).div(n);
    return { mean, sd: variance.sqrt() };
  };
  const overall = stats(rows.map((r) => new D(r.quarters).div(4)));
  const perShift = new Map<number, { mean: Decimal; sd: Decimal }>();
  for (const shift of new Set(rows.map((r) => r.shift))) {
    perShift.set(shift, stats(rows.filter((r) => r.shift === shift).map((r) => new D(r.quarters).div(4))));
  }
  const out = new Map<string, string>();
  for (const r of rows) {
    const s = perShift.get(r.shift) as { mean: Decimal; sd: Decimal };
    const raw = new D(r.quarters).div(4);
    const value = s.sd.isZero() ? overall.mean : overall.mean.plus(overall.sd.mul(raw.minus(s.mean)).div(s.sd));
    out.set(r.roll, value.toDecimalPlaces(2, D.ROUND_HALF_UP).toFixed(2));
  }
  return out;
}

async function newBatch(): Promise<void> {
  const res = await h.pool.query(
    `INSERT INTO scan_batches (hub_id, batch_ref) VALUES ('hub-t', $1) RETURNING id`,
    [randomUUID()],
  );
  batchId = res.rows[0].id;
  sheetNo = 0;
}

async function seed(n: number, shift: number, answers: Ans[], status = 'READ'): Promise<string> {
  sheetNo += 1;
  const res = await h.pool.query(
    `INSERT INTO sheets (batch_id, sheet_no, content_hash, object_key, byte_size, status, roll_no, shift, answers, read_at)
     VALUES ($1, $2, $3, 'k', 1, $4, $5, $6, $7::jsonb, now()) RETURNING id`,
    [batchId, sheetNo, randomUUID(), status, rollOf(n), shift, JSON.stringify(answers)],
  );
  return res.rows[0].id;
}

function admin() {
  return h.adminToken();
}

async function initialKey(shifts = [1, 2, 3], key: string[] = KEY) {
  return h.api('POST', '/admin/keys/initial', {
    token: admin(),
    body: { reason: 'official key', shifts: shifts.map((shift) => ({ shift, answers: key })) },
  });
}

async function revise(changes: unknown[], reason = 'objection upheld') {
  return h.api('POST', '/admin/keys/revisions', { token: admin(), body: { reason, changes } });
}

async function runs() {
  return (await h.api('GET', '/admin/revisions', { token: admin() })).json as any[];
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 20000, label = 'condition'): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await check()) {
      return;
    }
    await sleep(40);
  }
  throw new Error(`timed out waiting for ${label}`);
}

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parikshahub-score-'));
  store = new FsObjectStore(dir);
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  h = await startScoringHarness({ store });
  await h.resetState();
  await newBatch();
});

afterEach(async () => {
  for (const close of closers) {
    await close().catch(() => undefined);
  }
  closers = [];
  await h.close();
});

describe('scenario 10: the first answer key', () => {
  it('scores sheets to hand-computed marks and keeps the full history per sheet', async () => {
    const mixed: Ans[] = ['A', null, 'C', 'A', null, 'B', 'D', 'D', 'A', null];
    const a = await seed(1, 1, ALL_RIGHT);
    const b = await seed(2, 1, ALL_WRONG);
    const c = await seed(3, 1, mixed);

    const created = await initialKey([1]);
    expect(created.status).toBe(201);
    expect(created.json.version).toBe(1);
    expect(await h.marks.scoreAll()).toBe(3);

    const got = await h.pool.query(`SELECT sheet_id, quarters, correct, wrong, blank FROM scores ORDER BY quarters`);
    expect(got.rows.map((r) => [r.sheet_id, r.quarters, r.correct, r.wrong, r.blank])).toEqual([
      [b, -10, 0, 10, 0],
      [c, 18, 5, 2, 3],
      [a, 40, 10, 0, 0],
    ]);

    const history = await h.api('GET', `/admin/sheets/${c}/scores`, { token: admin() });
    expect(history.status).toBe(200);
    expect(history.json.scores).toHaveLength(1);
    expect(history.json.scores[0]).toMatchObject({ keyVersion: 1, quarters: 18 });
    expect(history.json.changes).toEqual([]);
    expect((await h.events('KeyVersionPublished')).map((e) => e.payload.version)).toEqual([1]);
  });

  it('refuses a second initial key, a revision before any key, and bad requests', async () => {
    const early = await revise([{ shift: 1, question: 1, answer: 'B' }]);
    expect(early.status).toBe(409);

    expect((await initialKey([1, 2])).status).toBe(201);
    expect((await initialKey([1, 2])).status).toBe(409);

    const dup = await h.api('POST', '/admin/keys/initial', {
      token: admin(),
      body: { reason: 'dup shifts', shifts: [{ shift: 1, answers: KEY }, { shift: 1, answers: KEY }] },
    });
    expect([409, 422]).toContain(dup.status);

    expect((await revise([{ shift: 9, question: 1, answer: 'B' }])).status).toBe(422);
    expect((await revise([{ shift: 1, question: 11, answer: 'B' }])).status).toBe(422);
    expect((await revise([{ shift: 1, question: 1, answer: 'A' }])).status).toBe(422);
    expect((await revise([{ shift: 1, question: 1, answer: 'B', dropped: true }])).status).toBe(400);
    expect((await revise([{ shift: 1, question: 1 }])).status).toBe(400);
    expect(
      (await revise([{ shift: 1, question: 1, answer: 'B' }, { shift: 1, question: 1, answer: 'C' }])).status,
    ).toBe(422);

    const versions = await h.api('GET', '/admin/keys', { token: admin() });
    expect(versions.json.map((v: any) => v.version)).toEqual([1]);
  });

  it('lets only an admin publish keys', async () => {
    const body = { reason: 'official key', shifts: [{ shift: 1, answers: KEY }] };
    expect((await h.api('POST', '/admin/keys/initial', { body })).status).toBe(401);
    expect((await h.api('POST', '/admin/keys/initial', { token: h.tokenFor('c-1', 'candidate'), body })).status).toBe(403);
    expect((await h.api('POST', '/admin/keys/initial', { token: h.tokenFor('r-1', 'reviewer'), body })).status).toBe(403);
    expect((await h.api('POST', '/admin/keys/initial', { token: admin(), body })).status).toBe(201);
  });

  it('refuses to change or delete anything once it is written', async () => {
    await seed(1, 1, ALL_RIGHT);
    await initialKey([1]);
    await h.marks.scoreAll();
    await h.marks.advanceRuns();
    await revise([{ shift: 1, question: 1, answer: 'B' }]);
    await h.marks.scoreAll();
    await h.marks.advanceRuns();
    for (const table of ['key_versions', 'key_shifts', 'answer_keys', 'scores', 'score_changes', 'normalisation_versions', 'shift_stats', 'normalised_scores']) {
      const rows = await h.pool.query(`SELECT count(*)::int AS n FROM ${table}`);
      expect(rows.rows[0].n, table).toBeGreaterThan(0);
    }

    const attempts: string[] = [
      `UPDATE answer_keys SET answer = 'D' WHERE version = 1 AND shift = 1 AND question_no = 1`,
      `DELETE FROM answer_keys WHERE version = 1`,
      `UPDATE key_versions SET reason = 'edited' WHERE version = 1`,
      `DELETE FROM key_shifts WHERE version = 1`,
      `UPDATE scores SET quarters = 99`,
      `DELETE FROM scores`,
      `DELETE FROM score_changes`,
      `UPDATE normalised_scores SET normalised = 99`,
      `DELETE FROM normalised_scores`,
      `UPDATE normalisation_versions SET candidates = 0`,
      `DELETE FROM shift_stats`,
    ];
    for (const sql of attempts) {
      await expect(h.pool.query(sql), sql).rejects.toThrow(/append-only/);
    }
    const left = await h.pool.query(`SELECT (SELECT count(*) FROM answer_keys)::int AS k, (SELECT count(*) FROM scores)::int AS s`);
    expect(left.rows[0]).toEqual({ k: 20, s: 2 });
  });
});

describe('scenario 10: a revised key rescoring only what it changes', () => {
  async function seedThreeShifts() {
    const ids = {
      s1a: await seed(11, 1, ALL_RIGHT),
      s1b: await seed(12, 1, ['A', null, 'C', 'A', null, 'B', 'D', 'D', 'A', null]),
      s2a: await seed(21, 2, ALL_RIGHT),
      s2b: await seed(22, 2, ['A', 'B', 'B', 'D', null, 'B', 'C', 'D', 'A', 'B']),
      s2c: await seed(23, 2, ['A', 'B', 'D', 'D', 'B', 'B', 'C', 'D', 'A', 'B']),
      s3a: await seed(31, 3, ALL_WRONG),
      s3b: await seed(32, 3, ALL_RIGHT),
    };
    return ids;
  }

  it('rescores only the shift whose key changed and lists every question that moved', async () => {
    const ids = await seedThreeShifts();
    await initialKey();
    expect(await h.marks.scoreAll()).toBe(7);
    await h.marks.advanceRuns();
    const first = await runs();
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ kind: 'KEY_REVISION', keyVersion: 1, status: 'DONE', normalisationVersion: 1 });

    const rev = await revise([
      { shift: 2, question: 3, answer: 'B' },
      { shift: 2, question: 5, dropped: true },
    ]);
    expect(rev.status).toBe(201);
    expect(rev.json).toMatchObject({ version: 2, shifts: [2] });

    expect(await h.marks.scoreAll()).toBe(3);
    const v2 = await h.pool.query(`SELECT s.roll_no, sc.shift, sc.quarters FROM scores sc JOIN sheets s ON s.id = sc.sheet_id WHERE sc.key_version = 2 ORDER BY s.roll_no`);
    expect(v2.rows.map((r) => [r.roll_no, r.shift, r.quarters])).toEqual([
      [rollOf(21), 2, 35],
      [rollOf(22), 2, 40],
      [rollOf(23), 2, 35],
    ]);
    const keyed = KEY.map((k, i) => (i === 2 ? 'B' : k));
    expect(rawQuarters(['A', 'B', 'B', 'D', null, 'B', 'C', 'D', 'A', 'B'], keyed, [5])).toBe(40);

    const total = await h.pool.query(`SELECT count(*)::int AS n FROM scores`);
    expect(total.rows[0].n).toBe(10);

    const changes = await h.pool.query(
      `SELECT s.roll_no, c.question_no, c.from_version, c.to_version, c.before_quarters, c.after_quarters
       FROM score_changes c JOIN sheets s ON s.id = c.sheet_id ORDER BY s.roll_no, c.question_no`,
    );
    expect(changes.rows.map((r) => [r.roll_no, r.question_no, r.from_version, r.to_version, r.before_quarters, r.after_quarters])).toEqual([
      [rollOf(21), 3, 1, 2, 4, -1],
      [rollOf(22), 3, 1, 2, -1, 4],
      [rollOf(22), 5, 1, 2, 0, 4],
      [rollOf(23), 5, 1, 2, -1, 4],
    ]);

    const detail = await h.api('GET', `/admin/sheets/${ids.s2b}/scores`, { token: admin() });
    expect(detail.json.scores.map((s: any) => [s.keyVersion, s.quarters])).toEqual([
      [1, 31],
      [2, 40],
    ]);

    const k2 = await h.pool.query(`SELECT shift, question_no, answer, dropped FROM answer_keys WHERE version = 2 AND question_no IN (3, 5) ORDER BY question_no`);
    expect(k2.rows).toEqual([
      { shift: 2, question_no: 3, answer: 'B', dropped: false },
      { shift: 2, question_no: 5, answer: null, dropped: true },
    ]);
    const shiftsInV2 = await h.pool.query(`SELECT shift FROM key_shifts WHERE version = 2`);
    expect(shiftsInV2.rows).toEqual([{ shift: 2 }]);

    await h.marks.advanceRuns();
    const all = await runs();
    expect(all.map((r) => [r.keyVersion, r.status, r.normalisationVersion])).toEqual([
      [1, 'DONE', 1],
      [2, 'DONE', 2],
    ]);
    const latest = await h.api('GET', '/admin/normalisations/latest', { token: admin() });
    expect(latest.json.version).toBe(2);
    expect(latest.json.keyVersions).toEqual({ '1': 1, '2': 2, '3': 1 });
    expect(latest.json.formula).toBe('zscore-population-v1');

    const raws = [
      { roll: rollOf(11), shift: 1, quarters: 40 },
      { roll: rollOf(12), shift: 1, quarters: 18 },
      { roll: rollOf(21), shift: 2, quarters: 35 },
      { roll: rollOf(22), shift: 2, quarters: 40 },
      { roll: rollOf(23), shift: 2, quarters: 35 },
      { roll: rollOf(31), shift: 3, quarters: -10 },
      { roll: rollOf(32), shift: 3, quarters: 40 },
    ];
    const expected = referenceNormalise(raws);
    const got = await h.pool.query(`SELECT roll_no, normalised::text AS n FROM normalised_scores WHERE norm_version = 2`);
    expect(got.rows).toHaveLength(7);
    for (const row of got.rows) {
      expect(row.n, row.roll_no).toBe(expected.get(row.roll_no));
    }
    const old = await h.pool.query(`SELECT count(*)::int AS n FROM normalised_scores WHERE norm_version = 1`);
    expect(old.rows[0].n).toBe(7);

    expect((await h.events('KeyVersionPublished')).map((e) => e.payload.version)).toEqual([1, 2]);
    expect((await h.events('NormalisationCompleted')).map((e) => e.payload.version)).toEqual([1, 2]);
    expect((await h.events('KeyRevisionApplied')).map((e) => [e.payload.keyVersion, e.payload.normalisationVersion])).toEqual([
      [1, 1],
      [2, 2],
    ]);
    const scored = await h.events('CandidateScored');
    expect(scored).toHaveLength(14);
    const forB = scored.filter((e) => e.aggregate_id === rollOf(22)).map((e) => [e.payload.normalisationVersion, e.payload.rawMarks]);
    expect(forB).toEqual([
      [1, '7.75'],
      [2, '10.00'],
    ]);

    const audit = await h.api('GET', '/admin/audit/scoring', { token: admin() });
    expect(audit.json).toMatchObject({ ok: true, pendingScoring: 0, openRuns: 0, failedRuns: 0, latestNormalisation: 2, latestNormalisationCurrent: true });
  });

  it('jumps a sheet from the first key straight to the newest when two revisions land before scoring', async () => {
    const x = await seed(1, 1, ALL_RIGHT);
    await seed(2, 2, ALL_RIGHT);
    await initialKey([1, 2]);
    await h.marks.scoreAll();
    await h.marks.advanceRuns();

    expect((await revise([{ shift: 1, question: 1, answer: 'B' }])).json.version).toBe(2);
    expect((await revise([{ shift: 1, question: 2, answer: 'C' }])).json.version).toBe(3);

    expect(await h.marks.scoreAll()).toBe(1);
    const scores = await h.pool.query(`SELECT key_version, quarters FROM scores WHERE sheet_id = $1 ORDER BY key_version`, [x]);
    expect(scores.rows).toEqual([
      { key_version: 1, quarters: 40 },
      { key_version: 3, quarters: 30 },
    ]);
    const changes = await h.pool.query(`SELECT question_no, from_version, to_version, before_quarters, after_quarters FROM score_changes WHERE sheet_id = $1 ORDER BY question_no`, [x]);
    expect(changes.rows).toEqual([
      { question_no: 1, from_version: 1, to_version: 3, before_quarters: 4, after_quarters: -1 },
      { question_no: 2, from_version: 1, to_version: 3, before_quarters: 4, after_quarters: -1 },
    ]);

    await h.marks.advanceRuns();
    const all = await runs();
    expect(all.map((r) => [r.keyVersion, r.status])).toEqual([
      [1, 'DONE'],
      [2, 'DONE'],
      [3, 'DONE'],
    ]);
    expect(all[1].normalisationVersion).toBe(all[2].normalisationVersion);
    expect(all[1].normalisationVersion).toBe(2);
    const versions = await h.pool.query(`SELECT count(*)::int AS n FROM normalisation_versions`);
    expect(versions.rows[0].n).toBe(2);
  });

  it('refuses a revision that changes nothing', async () => {
    await seed(1, 1, ALL_RIGHT);
    await initialKey([1]);
    const res = await revise([{ shift: 1, question: 1, answer: 'A' }]);
    expect(res.status).toBe(422);
    expect(res.json.code).toBe('no_change');
    const runsNow = await runs();
    expect(runsNow).toHaveLength(1);
  });
});

describe('scenario 10: normalisation', () => {
  it('matches an independent calculation for 150 random sheets across three shifts', async () => {
    const random = rng(21);
    const options = ['A', 'B', 'C', 'D'];
    const rows: { roll: string; shift: number; quarters: number }[] = [];
    for (let i = 0; i < 150; i += 1) {
      const shift = (i % 3) + 1;
      const skill = 0.3 + 0.15 * shift;
      const answers: Ans[] = KEY.map((k) => {
        const r = random();
        if (r < 0.1) {
          return null;
        }
        return r < 0.1 + skill * 0.7 ? k : (options[Math.floor(random() * 4)] as string);
      });
      await seed(i + 1, shift, answers);
      rows.push({ roll: rollOf(i + 1), shift, quarters: rawQuarters(answers, KEY) });
    }
    await initialKey();
    expect(await h.marks.scoreAll()).toBe(150);
    await h.marks.advanceRuns();

    const expected = referenceNormalise(rows);
    const got = await h.pool.query(`SELECT roll_no, raw_quarters, normalised::text AS n FROM normalised_scores WHERE norm_version = 1`);
    expect(got.rows).toHaveLength(150);
    for (const row of got.rows) {
      const wanted = rows.find((r) => r.roll === row.roll_no) as { quarters: number };
      expect(row.raw_quarters, row.roll_no).toBe(wanted.quarters);
      expect(row.n, row.roll_no).toBe(expected.get(row.roll_no));
    }
    const nv = await h.pool.query(`SELECT candidates FROM normalisation_versions WHERE version = 1`);
    expect(nv.rows[0].candidates).toBe(150);
    const stats = await h.pool.query(`SELECT shift, candidates FROM shift_stats WHERE norm_version = 1 ORDER BY shift`);
    expect(stats.rows).toEqual([
      { shift: 1, candidates: 50 },
      { shift: 2, candidates: 50 },
      { shift: 3, candidates: 50 },
    ]);
  });

  it('puts the questions that moved on each candidate scored event', async () => {
    await seed(1, 1, ALL_RIGHT);
    await seed(2, 1, ALL_WRONG);
    await initialKey([1]);
    for (let i = 0; i < 4; i += 1) {
      await h.marks.scoreAll();
      await h.marks.advanceRuns();
    }
    const revised = await revise([{ shift: 1, question: 1, answer: 'B' }]);
    expect([200, 201]).toContain(revised.status);
    for (let i = 0; i < 6; i += 1) {
      await h.marks.scoreAll();
      await h.marks.advanceRuns();
    }
    const events = await h.events('CandidateScored');
    const changesOf = (norm: number, n: number) =>
      events.find((e) => e.payload.normalisationVersion === norm && e.payload.rollNo === rollOf(n))?.payload.changes;
    expect(changesOf(1, 1)).toEqual([]);
    expect(changesOf(2, 1)).toEqual([{ questionNo: 1, fromVersion: 1, toVersion: 2, beforeQuarters: 4, afterQuarters: -1 }]);
    expect(changesOf(2, 2)).toEqual([{ questionNo: 1, fromVersion: 1, toVersion: 2, beforeQuarters: -1, afterQuarters: 4 }]);
  });

  it('reuses the same version when nothing changed and makes one version when asked at the same time', async () => {
    for (let i = 0; i < 30; i += 1) {
      await seed(i + 1, (i % 3) + 1, i % 2 ? ALL_RIGHT : ALL_WRONG);
    }
    await initialKey();
    await h.marks.scoreAll();

    const outcomes = await Promise.all([h.marks.normalise(), h.marks.normalise(), h.marks.normalise(), h.marks.normalise()]);
    for (const o of outcomes) {
      expect(o).toMatchObject({ kind: 'done', version: 1 });
    }
    expect(outcomes.filter((o) => o.kind === 'done' && !o.reused)).toHaveLength(1);
    const count = await h.pool.query(`SELECT count(*)::int AS n FROM normalisation_versions`);
    expect(count.rows[0].n).toBe(1);

    const again = await h.marks.normalise();
    expect(again).toMatchObject({ kind: 'done', version: 1, reused: true });
    expect(await h.events('NormalisationCompleted')).toHaveLength(1);
    expect(await h.events('CandidateScored')).toHaveLength(30);

    const refresh = await h.api('POST', '/admin/normalisations', { token: admin() });
    expect(refresh.status).toBe(202);
    await h.marks.advanceRuns();
    const all = await runs();
    expect(all.at(-1)).toMatchObject({ kind: 'REFRESH', status: 'DONE', normalisationVersion: 1 });
    expect(await h.events('CandidateScored')).toHaveLength(30);
  });

  it('refuses a refresh when there is no key', async () => {
    const res = await h.api('POST', '/admin/normalisations', { token: admin() });
    expect(res.status).toBe(409);
    const none = await h.api('GET', '/admin/normalisations/latest', { token: admin() });
    expect(none.status).toBe(404);
  });

  it('notices when the latest normalisation no longer covers every sheet', async () => {
    await seed(1, 1, ALL_RIGHT);
    await seed(2, 1, ALL_WRONG);
    await initialKey([1]);
    await h.marks.scoreAll();
    await h.marks.advanceRuns();
    const before = await h.api('GET', '/admin/audit/scoring', { token: admin() });
    expect(before.json).toMatchObject({ ok: true, latestNormalisationCurrent: true, pendingScoring: 0 });

    await seed(3, 1, ALL_RIGHT);
    const during = await h.api('GET', '/admin/audit/scoring', { token: admin() });
    expect(during.json.pendingScoring).toBe(1);
    expect(during.json.latestNormalisationCurrent).toBe(false);
    await h.marks.scoreAll();
    const stale = await h.api('GET', '/admin/audit/scoring', { token: admin() });
    expect(stale.json.pendingScoring).toBe(0);
    expect(stale.json.latestNormalisationCurrent).toBe(false);
    await h.marks.normalise();
    const fresh = await h.api('GET', '/admin/audit/scoring', { token: admin() });
    expect(fresh.json).toMatchObject({ ok: true, latestNormalisationCurrent: true, latestNormalisation: 2 });
  });
});

describe('scenario 10: sheets that block normalisation', () => {
  it('keeps scoring and waits while a sheet is in review, then finishes once it is resolved', async () => {
    const workers = h.scan.startWorkers();
    closers.push(() => workers.close());
    for (let i = 1; i <= 6; i += 1) {
      await seed(i, (i % 3) + 1, ALL_RIGHT);
    }
    await h.addCandidate(rollOf(7), 1);
    const smudged: Mark[] = ['A', 'B', '?', 'D', 'A', 'B', 'C', 'D', 'A', 'B'];
    const hub = h.hub('hub-r');
    await hub.uploadBatch('B-R', [encodeSheet({ roll: rollOf(7), answers: smudged })]);
    await waitFor(async () => {
      const r = await h.pool.query(`SELECT count(*)::int AS n FROM sheets WHERE status = 'REVIEW'`);
      return r.rows[0].n === 1;
    }, 15000, 'sheet to reach review');

    await initialKey();
    expect(await h.marks.scoreAll()).toBe(6);
    await h.marks.advanceRuns();
    let run = (await runs())[0];
    expect(run.status).toBe('WAITING_FOR_SHEETS');
    expect(run.detail).toMatch(/in review/);
    const versions = await h.pool.query(`SELECT count(*)::int AS n FROM normalisation_versions`);
    expect(versions.rows[0].n).toBe(0);
    expect(await h.events('CandidateScored')).toHaveLength(0);

    const reviewer = h.tokenFor('rev-1', 'reviewer');
    const open = await h.api('GET', '/admin/review', { token: reviewer });
    expect(open.json).toHaveLength(1);
    const fixed = await h.api('POST', `/admin/review/${open.json[0].id}/resolve`, {
      token: reviewer,
      body: { rollNo: rollOf(7), answers: ALL_RIGHT },
    });
    expect(fixed.status).toBe(200);

    expect(await h.marks.scoreAll()).toBe(1);
    await h.marks.advanceRuns();
    run = (await runs())[0];
    expect(run).toMatchObject({ status: 'DONE', normalisationVersion: 1 });
    const nv = await h.pool.query(`SELECT candidates FROM normalisation_versions WHERE version = 1`);
    expect(nv.rows[0].candidates).toBe(7);
  });

  it('waits on a quarantined sheet and finishes when that sheet is rejected', async () => {
    await seed(1, 1, ALL_RIGHT);
    await seed(2, 2, ALL_WRONG);
    const bad = await seed(3, 3, ALL_RIGHT, 'QUARANTINED');
    await initialKey();
    await h.marks.scoreAll();
    await h.marks.advanceRuns();
    expect((await runs())[0].status).toBe('WAITING_FOR_SHEETS');
    expect((await runs())[0].detail).toMatch(/quarantined/);

    expect((await h.api('POST', `/admin/sheets/${bad}/reject`, { token: h.tokenFor('c', 'candidate'), body: { reason: 'damaged scan' } })).status).toBe(403);
    expect((await h.api('POST', `/admin/sheets/${bad}/reject`, { token: admin(), body: { reason: 'x' } })).status).toBe(400);
    const done = await h.api('POST', `/admin/sheets/${bad}/reject`, { token: admin(), body: { reason: 'damaged scan, hub to resend' } });
    expect(done.status).toBe(200);
    expect(done.json.previousStatus).toBe('QUARANTINED');
    expect((await h.events('SheetRejected')).map((e) => e.aggregate_id)).toEqual([bad]);

    await h.marks.advanceRuns();
    expect((await runs())[0]).toMatchObject({ status: 'DONE', normalisationVersion: 1 });
    const nv = await h.pool.query(`SELECT candidates FROM normalisation_versions WHERE version = 1`);
    expect(nv.rows[0].candidates).toBe(2);
  });

  it('records a sheet with the wrong number of answers as a failure and never normalises around it silently', async () => {
    await seed(1, 1, ALL_RIGHT);
    const short = await seed(2, 1, ALL_RIGHT.slice(0, 9));
    await initialKey([1]);
    expect(await h.marks.scoreAll()).toBe(2);

    const failures = await h.pool.query(`SELECT sheet_id, key_version, reason FROM score_failures`);
    expect(failures.rows).toHaveLength(1);
    expect(failures.rows[0]).toMatchObject({ sheet_id: short, key_version: 1 });
    expect((await h.events('SheetScoringFailed')).map((e) => e.aggregate_id)).toEqual([short]);
    const scored = await h.pool.query(`SELECT count(*)::int AS n FROM scores`);
    expect(scored.rows[0].n).toBe(1);

    await h.marks.advanceRuns();
    const run = (await runs())[0];
    expect(run.status).toBe('WAITING_FOR_SHEETS');
    expect(run.detail).toMatch(/could not be scored/);
    expect(await h.marks.scoreAll()).toBe(0);

    const ok = await h.api('POST', `/admin/sheets/${(await h.pool.query(`SELECT id FROM sheets WHERE roll_no = $1`, [rollOf(1)])).rows[0].id}/reject`, {
      token: admin(),
      body: { reason: 'should not be allowed' },
    });
    expect(ok.status).toBe(409);
    expect((await h.api('POST', `/admin/sheets/${randomUUID()}/reject`, { token: admin(), body: { reason: 'no such sheet' } })).status).toBe(404);

    const rejected = await h.api('POST', `/admin/sheets/${short}/reject`, { token: admin(), body: { reason: 'answer area damaged' } });
    expect(rejected.status).toBe(200);
    await h.marks.advanceRuns();
    expect((await runs())[0]).toMatchObject({ status: 'DONE', normalisationVersion: 1 });
  });

  it('does not normalise when there is no key for a shift that has read sheets', async () => {
    await seed(1, 1, ALL_RIGHT);
    await seed(2, 2, ALL_RIGHT);
    await initialKey([1]);
    await h.marks.scoreAll();
    const outcome = await h.marks.normalise();
    expect(outcome).toMatchObject({ kind: 'blocked' });
    expect((outcome as { reason: string }).reason).toMatch(/no answer key/);
  });
});

describe('scenario 10: scoring workers that die or run side by side', () => {
  it('scores each sheet exactly once when three workers pull at the same time', async () => {
    for (let i = 0; i < 240; i += 1) {
      await seed(i + 1, (i % 3) + 1, i % 2 ? ALL_RIGHT : ALL_WRONG);
    }
    await initialKey();
    const parts = await Promise.all([h.marks.scoreAll(), h.marks.scoreAll(), h.marks.scoreAll()]);
    expect(parts.reduce((a, b) => a + b, 0)).toBe(240);
    const res = await h.pool.query(`SELECT count(*)::int AS n, count(DISTINCT sheet_id)::int AS d FROM scores`);
    expect(res.rows[0]).toEqual({ n: 240, d: 240 });
  });

  it('finishes exactly once per sheet after a scoring worker is killed part way', async () => {
    const total = 300;
    for (let i = 0; i < total; i += 1) {
      await seed(i + 1, (i % 3) + 1, i % 3 === 0 ? ALL_RIGHT : ['A', null, 'C', 'A', 'A', 'B', 'D', 'D', 'A', 'B']);
    }
    await initialKey();

    const child = spawn(process.execPath, ['--import', 'tsx', 'src/services/scoring/scoreWorker.ts'], {
      env: {
        ...process.env,
        SCORING_DB_URL: scoringTestDbUrl(),
        REDIS_URL: redisUrl(),
        SCORE_CRASH_AFTER: '60',
        SCORE_BATCH_SIZE: '20',
        SCORE_LANES: '1',
        SCORE_POLL_MS: '20',
        LOG_LEVEL: 'silent',
      },
      stdio: 'ignore',
    });
    closers.push(async () => {
      child.kill('SIGKILL');
    });
    const exit = await new Promise<{ code: number | null; signal: string | null }>((resolve) => {
      child.on('exit', (code, signal) => resolve({ code, signal }));
    });
    expect(exit.code === 0 && exit.signal === null).toBe(false);

    const partial = await h.pool.query(`SELECT count(*)::int AS n FROM scores`);
    expect(partial.rows[0].n).toBeGreaterThanOrEqual(60);
    expect(partial.rows[0].n).toBeLessThan(total);

    const loops = h.marks.startLoops();
    closers.push(() => loops.stop());
    await waitFor(async () => (await runs())[0]?.status === 'DONE', 30000, 'survivor to finish the run');

    const res = await h.pool.query(`SELECT count(*)::int AS n, count(DISTINCT sheet_id)::int AS d FROM scores`);
    expect(res.rows[0]).toEqual({ n: total, d: total });
    const nv = await h.pool.query(`SELECT candidates FROM normalisation_versions`);
    expect(nv.rows).toEqual([{ candidates: total }]);
    expect(await h.events('CandidateScored')).toHaveLength(total);
    const audit = await h.api('GET', '/admin/audit/scoring', { token: admin() });
    expect(audit.json).toMatchObject({ ok: true, pendingScoring: 0, latestNormalisationCurrent: true });
  }, 90000);

  it('drives a revision to the end on its own with the background loops', async () => {
    for (let i = 0; i < 60; i += 1) {
      await seed(i + 1, (i % 3) + 1, ALL_RIGHT);
    }
    const loops = h.marks.startLoops();
    closers.push(() => loops.stop());
    await initialKey();
    await waitFor(async () => (await runs())[0]?.status === 'DONE', 20000, 'first run');

    await revise([{ shift: 3, question: 10, answer: 'A' }]);
    await waitFor(async () => (await runs()).length === 2 && (await runs())[1].status === 'DONE', 20000, 'second run');
    const v2 = await h.pool.query(`SELECT shift, count(*)::int AS n FROM scores WHERE key_version = 2 GROUP BY shift`);
    expect(v2.rows).toEqual([{ shift: 3, n: 20 }]);
    const latest = await h.api('GET', '/admin/normalisations/latest', { token: admin() });
    expect(latest.json.version).toBe(2);
    expect(latest.json.keyVersions).toEqual({ '1': 1, '2': 1, '3': 2 });
  }, 60000);
});

import { createHash, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildEnvelope } from '../../src/common/events.js';
import { quartersToMarks } from '../../src/services/results/service.js';
import { rollOf, startResultsHarness, type Cand, type ResultsHarness } from '../helpers/resultsHarness.js';

let h: ResultsHarness;

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

const SIX: Cand[] = [
  { n: 1, shift: 1, quarters: 50, wrong: 2, normalised: '12.50', dob: '2000-01-01' },
  { n: 2, shift: 1, quarters: 50, wrong: 2, normalised: '12.50', dob: '2000-06-01' },
  { n: 3, shift: 2, quarters: 52, wrong: 3, normalised: '12.50', dob: '1999-01-01' },
  { n: 4, shift: 2, quarters: 36, wrong: 5, normalised: '9.00', dob: '2001-03-03' },
  { n: 5, shift: 3, quarters: 36, wrong: 5, normalised: '9.00', dob: '2001-03-03' },
  { n: 6, shift: 3, quarters: -6, wrong: 6, normalised: '-1.50', dob: '1998-12-12' },
];

function inSeconds(seconds: number): string {
  return new Date(h.clock.now().getTime() + seconds * 1000).toISOString();
}

async function stage(publishAt: string, reason = 'first publication') {
  return h.api('POST', '/admin/results/revisions', { token: h.adminToken(), body: { publishAt, reason } });
}

function lookup(cand: Cand, dob = cand.dob) {
  return h.api('GET', `/results/lookup?rollNo=${rollOf(cand.n)}&dob=${dob}`);
}

beforeEach(async () => {
  h = await startResultsHarness();
  await h.resetState();
});

afterEach(async () => {
  await h.close();
});

describe('scenario 12: results go live at the minute', () => {
  it('answers nothing before the minute and the right marks at the minute', async () => {
    await h.loadNormalisation(SIX, 1);
    const at = inSeconds(120);
    const staged = await stage(at);
    expect(staged.status).toBe(201);
    expect(staged.json).toMatchObject({ revision: 1, candidates: 6 });

    for (const cand of [SIX[0] as Cand, SIX[5] as Cand]) {
      const early = await lookup(cand);
      expect(early.status).toBe(404);
      expect(early.json.code).toBe('not_published');
    }
    const earlyWrong = await lookup(SIX[0] as Cand, '1990-01-01');
    expect(earlyWrong.json).toEqual((await lookup(SIX[0] as Cand)).json);

    h.clock.set(new Date(new Date(at).getTime() - 1));
    expect((await lookup(SIX[0] as Cand)).status).toBe(404);

    h.clock.set(new Date(at));
    const live = await lookup(SIX[0] as Cand);
    expect(live.status).toBe(200);
    expect(live.json).toMatchObject({
      rollNo: rollOf(1),
      shift: 1,
      rawMarks: '12.50',
      normalisedMarks: '12.50',
      rank: 1,
      outOf: 6,
      revision: 1,
      publishedAt: at,
    });
    const negative = await lookup(SIX[5] as Cand);
    expect(negative.json).toMatchObject({ rawMarks: '-1.50', normalisedMarks: '-1.50', rank: 6 });
  });

  it('ranks by normalised marks, then fewer wrong answers, then older date of birth, and equal candidates share a rank', async () => {
    await h.loadNormalisation(SIX, 1);
    const at = inSeconds(30);
    await stage(at);
    h.clock.set(new Date(at));
    const ranks: number[] = [];
    for (const c of SIX) {
      ranks.push((await lookup(c)).json.rank);
    }
    expect(ranks).toEqual([1, 2, 3, 4, 4, 6]);
  });

  it('gives the same answer for an unknown roll number and a wrong date of birth, and rejects malformed input', async () => {
    await h.loadNormalisation(SIX, 1);
    const at = inSeconds(10);
    await stage(at);
    h.clock.set(new Date(at));
    const wrongDob = await lookup(SIX[0] as Cand, '1990-02-02');
    const unknownRoll = await h.api('GET', `/results/lookup?rollNo=${rollOf(999)}&dob=2000-01-01`);
    expect(wrongDob.status).toBe(404);
    expect(wrongDob.json).toEqual(unknownRoll.json);
    expect(wrongDob.json.code).toBe('not_found');
    expect((await h.api('GET', '/results/lookup?rollNo=abc&dob=2000-01-01')).status).toBe(400);
    expect((await h.api('GET', `/results/lookup?rollNo=${rollOf(1)}&dob=01-01-2000`)).status).toBe(400);
    expect((await h.api('GET', `/results/lookup?rollNo=${rollOf(1)}`)).status).toBe(400);
  });

  it('keeps one row when the same score event arrives twice', async () => {
    const cand = SIX[0] as Cand;
    await h.applicantEvent(cand);
    const envelope = buildEnvelope(
      'scoring',
      {
        type: 'CandidateScored',
        aggregateId: rollOf(1),
        payload: {
          rollNo: rollOf(1),
          applicantId: h.applicantOf(cand),
          shift: 1,
          keyVersion: 1,
          normalisationVersion: 1,
          rawQuarters: cand.quarters,
          wrongAnswers: cand.wrong,
          normalisedMarks: cand.normalised,
        },
      },
      new Date(),
    );
    expect(await h.service.handleScoringEvent(envelope)).toBe(true);
    expect(await h.service.handleScoringEvent(envelope)).toBe(false);
    const rows = await h.pool.query(`SELECT count(*)::int AS n FROM staged_scores`);
    expect(rows.rows[0].n).toBe(1);

    const other = buildEnvelope('scoring', { type: 'CandidateScored', aggregateId: rollOf(1), payload: envelope.payload }, new Date());
    expect(await h.service.handleScoringEvent(other)).toBe(true);
    const still = await h.pool.query(`SELECT count(*)::int AS n FROM staged_scores`);
    expect(still.rows[0].n).toBe(1);
  });
});

describe('scenario 12: staging only when every sheet is scored against the final key', () => {
  it('refuses while a key revision is still open and accepts once it has finished with a newer normalisation', async () => {
    const run1 = randomUUID();
    const run2 = randomUUID();
    await h.keyPublishedEvent(1, run1);
    await h.loadNormalisation(SIX, 1);
    await h.keyAppliedEvent(run1, 1, 1);
    await h.keyPublishedEvent(2, run2);

    const ready = await h.api('GET', '/admin/results/readiness', { token: h.adminToken() });
    expect(ready.json.canStage).toBe(false);
    expect(ready.json.openKeyRuns).toBe(1);
    const blocked = await stage(inSeconds(60));
    expect(blocked.status).toBe(409);
    expect(blocked.json.code).toBe('key_revision_open');

    const changed = SIX.map((c) => (c.n === 6 ? { ...c, quarters: 10, normalised: '2.50' } : c));
    await h.loadNormalisation(changed, 2, 2);
    await h.keyAppliedEvent(run2, 2, 2);
    const ok = await stage(inSeconds(60));
    expect(ok.status).toBe(201);
    const used = await h.pool.query(`SELECT norm_version FROM result_revisions`);
    expect(used.rows).toEqual([{ norm_version: 2 }]);
    const sixth = await h.pool.query(`SELECT raw_quarters, normalised::text AS n FROM results WHERE roll_no = $1`, [rollOf(6)]);
    expect(sixth.rows[0]).toEqual({ raw_quarters: 10, n: '2.50' });
  });

  it('refuses a failed key run, a half arrived normalisation and a missing date of birth', async () => {
    const run = randomUUID();
    await h.keyPublishedEvent(1, run);
    await h.service.handleScoringEvent({
      eventId: randomUUID(),
      type: 'RevisionRunFailed',
      version: 1,
      occurredAt: new Date().toISOString(),
      traceId: 't',
      producer: 'scoring',
      aggregateId: run,
      payload: { runId: run, keyVersion: 1 },
    });
    expect((await stage(inSeconds(60))).json.code).toBe('no_normalisation');

    for (const c of SIX.slice(0, 5)) {
      await h.applicantEvent(c);
      await h.scoredEvent(c, 1);
    }
    await h.normalisationEvent(1, 6);
    await h.keyAppliedEvent(run, 1, 1);
    const half = await stage(inSeconds(60));
    expect(half.status).toBe(409);
    expect(half.json.code).toBe('incomplete_staging');
    expect(half.json.error).toMatch(/5 of 6/);

    await h.scoredEvent(SIX[5] as Cand, 1);
    const noDob = await stage(inSeconds(60));
    expect(noDob.json.code).toBe('missing_dob');

    await h.applicantEvent(SIX[5] as Cand);
    expect((await stage(inSeconds(60))).status).toBe(201);
  });

  it('refuses a time in the past, a time before the previous revision, and the same normalisation twice', async () => {
    await h.loadNormalisation(SIX, 1);
    expect((await stage(inSeconds(-5))).json.code).toBe('publish_time_past');
    const first = await stage(inSeconds(600));
    expect(first.status).toBe(201);
    expect((await stage(inSeconds(900))).json.code).toBe('nothing_new');

    await h.loadNormalisation(SIX.map((c) => (c.n === 1 ? { ...c, normalised: '13.00' } : c)), 2);
    const early = await stage(inSeconds(300), 'correction');
    expect(early.status).toBe(422);
    expect(early.json.code).toBe('publish_time_order');
    const stale = await h.api('POST', '/admin/results/revisions', {
      token: h.adminToken(),
      body: { publishAt: inSeconds(1200), reason: 'wrong version', normalisationVersion: 1 },
    });
    expect(stale.json.code).toBe('stale_normalisation');
    expect((await stage(inSeconds(1200), 'correction')).status).toBe(201);
  });

  it('lets only an admin stage and only staff read the status', async () => {
    await h.loadNormalisation(SIX, 1);
    const body = { publishAt: inSeconds(60), reason: 'first publication' };
    expect((await h.api('POST', '/admin/results/revisions', { body })).status).toBe(401);
    expect((await h.api('POST', '/admin/results/revisions', { token: h.tokenFor('c', 'candidate'), body })).status).toBe(403);
    expect((await h.api('POST', '/admin/results/revisions', { token: h.tokenFor('d', 'department'), body })).status).toBe(403);
    expect((await h.api('GET', '/admin/results/readiness', { token: h.tokenFor('c', 'candidate') })).status).toBe(403);
    expect((await h.api('GET', '/admin/results/readiness', { token: h.tokenFor('o', 'ops') })).status).toBe(200);
  });
});

describe('scenario 12 and 14: a correction is a new revision', () => {
  async function rowsHash(revision: number): Promise<string> {
    const res = await h.pool.query(
      `SELECT roll_no, shift, raw_quarters, wrong, normalised::text AS n, merit_rank FROM results WHERE revision = $1 ORDER BY roll_no`,
      [revision],
    );
    return createHash('sha256').update(JSON.stringify(res.rows)).digest('hex');
  }

  it('keeps the old revision untouched and switches lookups at the new minute', async () => {
    await h.loadNormalisation(SIX, 1);
    const t1 = inSeconds(60);
    await stage(t1);
    h.clock.set(new Date(t1));
    expect((await lookup(SIX[5] as Cand)).json).toMatchObject({ revision: 1, normalisedMarks: '-1.50', rank: 6 });
    const before = await rowsHash(1);

    const corrected = SIX.map((c) => (c.n === 6 ? { ...c, quarters: 60, wrong: 1, normalised: '13.00' } : c));
    await h.loadNormalisation(corrected, 2);
    const t2 = new Date(h.clock.now().getTime() + 300_000).toISOString();
    const second = await stage(t2, 'objection 12 upheld');
    expect(second.json.revision).toBe(2);

    expect((await lookup(SIX[5] as Cand)).json.revision).toBe(1);
    h.clock.set(new Date(new Date(t2).getTime() - 1));
    expect((await lookup(SIX[5] as Cand)).json.revision).toBe(1);
    h.clock.set(new Date(t2));
    const now = await lookup(SIX[5] as Cand);
    expect(now.json).toMatchObject({ revision: 2, rawMarks: '15.00', normalisedMarks: '13.00', rank: 1, publishedAt: t2 });
    expect(await rowsHash(1)).toBe(before);

    const history = await h.api('GET', `/admin/results/candidates/${rollOf(6)}`, { token: h.adminToken() });
    expect(history.json.map((r: any) => [r.revision, r.normalisedMarks, r.rank, r.published])).toEqual([
      [1, '-1.50', 6, true],
      [2, '13.00', 1, true],
    ]);
  });

  it('tells the candidate why the marks changed: the reason, the earlier marks and the questions that moved', async () => {
    await h.loadNormalisation(SIX, 1);
    const t1 = inSeconds(60);
    await stage(t1, 'first publication');
    h.clock.set(new Date(t1));
    expect((await lookup(SIX[5] as Cand)).json).toMatchObject({ revision: 1, reason: 'first publication', previous: null, changes: [] });

    const corrected = SIX.map((c) => (c.n === 6 ? { ...c, quarters: 60, wrong: 1, normalised: '13.00' } : c));
    const moved = [
      { questionNo: 7, fromVersion: 1, toVersion: 2, beforeQuarters: -1, afterQuarters: 4 },
      { questionNo: 9, fromVersion: 1, toVersion: 2, beforeQuarters: 0, afterQuarters: 4 },
    ];
    for (const c of corrected) {
      await h.applicantEvent(c);
      await h.scoredEvent(c, 2, 2, c.n === 6 ? moved : []);
    }
    await h.normalisationEvent(2, corrected.length);
    const t2 = inSeconds(300);
    await stage(t2, 'answer key revised, questions 7 and 9 corrected');

    h.clock.set(new Date(new Date(t2).getTime() - 1));
    expect((await lookup(SIX[5] as Cand)).json).toMatchObject({ revision: 1, previous: null, changes: [] });

    h.clock.set(new Date(t2));
    const second = (await lookup(SIX[5] as Cand)).json;
    expect(second).toMatchObject({
      revision: 2,
      reason: 'answer key revised, questions 7 and 9 corrected',
      previous: { revision: 1, publishedAt: t1, rawMarks: '-1.50', normalisedMarks: '-1.50', rank: 6 },
    });
    expect(second.changes).toEqual([
      { questionNo: 7, fromKeyVersion: 1, toKeyVersion: 2, before: '-0.25', after: '1.00' },
      { questionNo: 9, fromKeyVersion: 1, toKeyVersion: 2, before: '0.00', after: '1.00' },
    ]);
    const untouched = (await lookup(SIX[0] as Cand)).json;
    expect(untouched.changes).toEqual([]);
    expect(untouched.previous).toMatchObject({ revision: 1 });
    const wrongDob = await lookup(SIX[5] as Cand, '1990-01-01');
    expect(wrongDob.status).toBe(404);
    expect(JSON.stringify(wrongDob.json)).not.toContain('answer key revised');
  });

  it('refuses to change or delete anything once it is staged', async () => {
    await h.loadNormalisation(SIX, 1);
    await stage(inSeconds(60));
    const attempts = [
      `UPDATE results SET normalised = 99`,
      `DELETE FROM results`,
      `UPDATE staged_scores SET normalised = 99`,
      `DELETE FROM staged_scores`,
      `UPDATE norm_versions SET candidates = 1`,
      `DELETE FROM result_revisions`,
      `UPDATE result_revisions SET publish_at = now()`,
      `UPDATE result_revisions SET reason = 'edited'`,
    ];
    for (const sql of attempts) {
      await expect(h.pool.query(sql), sql).rejects.toThrow(/append-only/);
    }
    await h.pool.query(`UPDATE result_revisions SET announced_at = now()`);
    await expect(h.pool.query(`UPDATE result_revisions SET announced_at = now() + interval '1 day'`)).rejects.toThrow(/append-only/);
  });

  it('announces each revision once even when several announcers race', async () => {
    await h.loadNormalisation(SIX, 1);
    const at = inSeconds(30);
    await stage(at);
    expect(await h.service.announceDue()).toBe(0);
    h.clock.set(new Date(new Date(at).getTime() + 1000));
    const parts = await Promise.all([1, 2, 3, 4].map(() => h.service.announceDue()));
    expect(parts.reduce((a, b) => a + b, 0)).toBe(1);
    expect(await h.service.announceDue()).toBe(0);
    const events = await h.events('ResultsPublished');
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toMatchObject({ revision: 1, candidates: 6 });
    expect(await h.events('ResultsStaged')).toHaveLength(1);
  });
});

describe('the merit list for departments', () => {
  it('is closed before the minute and then pages in rank order for departments and admins only', async () => {
    await h.loadNormalisation(SIX, 1);
    const at = inSeconds(30);
    await stage(at);
    const dept = h.tokenFor('dep-1', 'department');
    expect((await h.api('GET', '/merit', { token: dept })).status).toBe(404);
    h.clock.set(new Date(at));

    expect((await h.api('GET', '/merit')).status).toBe(401);
    expect((await h.api('GET', '/merit', { token: h.tokenFor('c', 'candidate') })).status).toBe(403);
    expect((await h.api('GET', '/merit?revision=2', { token: dept })).status).toBe(404);

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const res: { status: number; json: any } = await h.api('GET', `/merit?limit=4${cursor ? `&cursor=${cursor}` : ''}`, { token: dept });
      expect(res.status).toBe(200);
      seen.push(...res.json.rows.map((r: any) => `${r.rank}:${r.rollNo}`));
      cursor = res.json.next;
      pages += 1;
    } while (cursor);
    expect(pages).toBe(2);
    expect(seen).toEqual([`1:${rollOf(1)}`, `2:${rollOf(2)}`, `3:${rollOf(3)}`, `4:${rollOf(4)}`, `4:${rollOf(5)}`, `6:${rollOf(6)}`]);
  });
});

describe('ranking and the audit', () => {
  it('matches an independent ranking for 300 candidates with many ties', async () => {
    const random = rng(5);
    const dobs = ['1998-01-01', '1999-05-05', '2000-02-02', '2001-09-09'];
    const marks = ['10.00', '10.25', '9.50', '12.75', '3.00'];
    const cands: Cand[] = Array.from({ length: 300 }, (_, i) => ({
      n: i + 1,
      shift: (i % 3) + 1,
      quarters: Math.floor(random() * 80),
      wrong: Math.floor(random() * 4),
      normalised: marks[Math.floor(random() * marks.length)] as string,
      dob: dobs[Math.floor(random() * dobs.length)] as string,
    }));
    await h.loadNormalisation(cands, 1);
    const at = inSeconds(10);
    expect((await stage(at)).status).toBe(201);
    const got = await h.pool.query(`SELECT roll_no, merit_rank FROM results WHERE revision = 1`);
    const byRoll = new Map(got.rows.map((r) => [r.roll_no as string, r.merit_rank as number]));
    for (const c of cands) {
      const better = cands.filter((o) => {
        if (Number(o.normalised) !== Number(c.normalised)) {
          return Number(o.normalised) > Number(c.normalised);
        }
        if (o.wrong !== c.wrong) {
          return o.wrong < c.wrong;
        }
        return o.dob < c.dob;
      }).length;
      expect(byRoll.get(rollOf(c.n)), rollOf(c.n)).toBe(1 + better);
    }
    h.clock.set(new Date(at));
    const audit = await h.api('GET', '/admin/audit/results', { token: h.adminToken() });
    expect(audit.json).toMatchObject({ ok: true, revisions: 1, rankMismatches: [] });
  });

  it('catches a rank that was changed behind the service', async () => {
    await h.loadNormalisation(SIX, 1);
    await stage(inSeconds(60));
    await h.pool.query(`ALTER TABLE results DISABLE TRIGGER results_append_only`);
    try {
      await h.pool.query(`UPDATE results SET merit_rank = 1 WHERE roll_no = $1`, [rollOf(6)]);
    } finally {
      await h.pool.query(`ALTER TABLE results ENABLE TRIGGER results_append_only`);
    }
    const audit = await h.api('GET', '/admin/audit/results', { token: h.adminToken() });
    expect(audit.json.ok).toBe(false);
    expect(audit.json.rankMismatches).toEqual([1]);
  });

  it('formats quarter marks exactly', () => {
    expect([0, 1, 2, 3, 4, 41, -1, -2, -6, -10].map(quartersToMarks)).toEqual([
      '0.00',
      '0.25',
      '0.50',
      '0.75',
      '1.00',
      '10.25',
      '-0.25',
      '-0.50',
      '-1.50',
      '-2.50',
    ]);
  });
});

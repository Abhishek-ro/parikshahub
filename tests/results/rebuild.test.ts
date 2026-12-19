import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { rollOf, startResultsHarness, type Cand, type ResultsHarness } from '../helpers/resultsHarness.js';

let h: ResultsHarness;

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

function stage(publishAt: string, reason: string, rebuildOf?: number, token = h.adminToken()) {
  return h.api('POST', '/admin/results/revisions', { token, body: { publishAt, reason, ...(rebuildOf === undefined ? {} : { rebuildOf }) } });
}

function check(revision: number, token = h.adminToken()) {
  return h.api('GET', `/admin/results/revisions/${revision}/rebuild`, { token });
}

async function corrupt(sql: string, params: unknown[]) {
  await h.pool.query(`ALTER TABLE results DISABLE TRIGGER results_append_only`);
  try {
    await h.pool.query(sql, params);
  } finally {
    await h.pool.query(`ALTER TABLE results ENABLE TRIGGER results_append_only`);
  }
}

beforeEach(async () => {
  h = await startResultsHarness();
  await h.resetState();
});

afterEach(async () => {
  await h.close();
});

describe('scenario 18: rebuild and verify the merit list', () => {
  it('finds nothing wrong in a revision that was staged normally', async () => {
    await h.loadNormalisation(SIX, 1);
    expect((await stage(inSeconds(60), 'first publication')).status).toBe(201);
    const res = await check(1);
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({
      revision: 1,
      normalisationVersion: 1,
      storedCandidates: 6,
      rebuiltCandidates: 6,
      identical: true,
      differenceCount: 0,
      differences: [],
    });
  });

  it('names the candidates whose stored rank or marks no longer match', async () => {
    await h.loadNormalisation(SIX, 1);
    await stage(inSeconds(60), 'first publication');
    await corrupt(`UPDATE results SET merit_rank = 1 WHERE roll_no = $1`, [rollOf(6)]);
    await corrupt(`UPDATE results SET normalised = 13.00 WHERE roll_no = $1`, [rollOf(4)]);
    await corrupt(`DELETE FROM results WHERE roll_no = $1`, [rollOf(5)]);

    const res = await check(1);
    expect(res.json.identical).toBe(false);
    expect(res.json.storedCandidates).toBe(5);
    expect(res.json.rebuiltCandidates).toBe(6);
    expect(res.json.differenceCount).toBe(3);
    const byRoll = new Map<string, any>(res.json.differences.map((d: any) => [d.rollNo, d]));
    expect(byRoll.get(rollOf(6))).toMatchObject({ storedRank: 1, rebuiltRank: 6 });
    expect(byRoll.get(rollOf(4))).toMatchObject({ storedNormalised: '13.00', rebuiltNormalised: '9.00' });
    expect(byRoll.get(rollOf(5))).toMatchObject({ storedRank: null, rebuiltRank: 4 });
  });

  it('rebuilds into a new revision that checks clean and leaves the old one untouched', async () => {
    await h.loadNormalisation(SIX, 1);
    const first = inSeconds(60);
    await stage(first, 'first publication');
    await corrupt(`UPDATE results SET merit_rank = 2 WHERE roll_no = $1`, [rollOf(6)]);
    expect((await check(1)).json.identical).toBe(false);
    const before = await h.pool.query(`SELECT roll_no, merit_rank FROM results WHERE revision = 1 ORDER BY roll_no`);

    const plain = await stage(inSeconds(120), 'rebuild');
    expect(plain.status).toBe(409);
    expect(plain.json.code).toBe('nothing_new');

    const rebuilt = await stage(inSeconds(120), 'rank rebuilt from the scores', 1);
    expect(rebuilt.status).toBe(201);
    expect(rebuilt.json.revision).toBe(2);
    expect((await check(2)).json).toMatchObject({ identical: true, storedCandidates: 6 });

    const after = await h.pool.query(`SELECT roll_no, merit_rank FROM results WHERE revision = 1 ORDER BY roll_no`);
    expect(after.rows).toEqual(before.rows);
    const ranks = await h.pool.query(`SELECT merit_rank FROM results WHERE revision = 2 ORDER BY roll_no`);
    expect(ranks.rows.map((r: any) => r.merit_rank)).toEqual([1, 2, 3, 4, 4, 6]);

    const events = await h.events('ResultsStaged');
    expect(events.map((e) => e.payload.rebuildOf ?? null)).toEqual([null, 1]);
  });

  it('refuses to rebuild from a revision that used an older normalisation', async () => {
    await h.loadNormalisation(SIX, 1);
    await stage(inSeconds(60), 'first publication');
    await h.loadNormalisation(SIX.map((c) => (c.n === 1 ? { ...c, normalised: '13.00' } : c)), 2);
    const res = await stage(inSeconds(120), 'rebuild', 1);
    expect(res.status).toBe(409);
    expect(res.json.code).toBe('rebuild_stale');
    expect((await stage(inSeconds(120), 'rebuild', 99)).json.code).toBe('no_such_revision');
  });

  it('is only for staff and says so for a revision that does not exist', async () => {
    await h.loadNormalisation(SIX, 1);
    await stage(inSeconds(60), 'first publication');
    expect((await check(1, h.tokenFor('someone', 'candidate'))).status).toBe(403);
    expect((await check(1, h.tokenFor('ops-1', 'ops'))).status).toBe(200);
    expect((await check(7)).status).toBe(404);
    expect((await h.api('GET', '/admin/results/revisions/1/rebuild')).status).toBe(401);
  });
});

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { FsObjectStore } from '../../src/common/objectStore.js';
import { sleep } from '../../src/common/util.js';
import { encodeSheet, type Mark } from '../../src/services/scoring/sheetFormat.js';
import { rollOf, startScoringHarness, type ScoringHarness } from '../helpers/scoringHarness.js';

let dir: string;
let store: FsObjectStore;
let h: ScoringHarness;
let closers: (() => Promise<void>)[] = [];
let batchId = '';
let sheetNo = 0;

const KEY = ['A', 'B', 'C', 'D', 'A', 'B', 'C', 'D', 'A', 'B'];
const ANSWERS: Mark[] = ['A', 'B', null, 'D', 'C', 'A', 'B', 'B', null, 'D'];

function sheet(n: number): Buffer {
  return encodeSheet({ roll: rollOf(n), answers: ANSWERS });
}

function sheets(from: number, count: number): Buffer[] {
  return Array.from({ length: count }, (_, i) => sheet(from + i));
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

async function counts(): Promise<Record<string, number>> {
  const res = await h.pool.query(`SELECT status, count(*)::int AS n FROM sheets GROUP BY status`);
  const out: Record<string, number> = { RECEIVED: 0, READ: 0, REVIEW: 0, QUARANTINED: 0, REJECTED: 0 };
  for (const r of res.rows) {
    out[r.status] = r.n;
  }
  return out;
}

async function seedCandidates(from: number, count: number): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await h.addCandidate(rollOf(from + i), (i % 3) + 1);
  }
}

async function newBatch(): Promise<void> {
  const res = await h.pool.query(
    `INSERT INTO scan_batches (hub_id, batch_ref) VALUES ('hub-t', $1) RETURNING id`,
    [randomUUID()],
  );
  batchId = res.rows[0].id;
  sheetNo = 0;
}

async function seedRead(n: number, status = 'READ'): Promise<string> {
  sheetNo += 1;
  const res = await h.pool.query(
    `INSERT INTO sheets (batch_id, sheet_no, content_hash, object_key, byte_size, status, roll_no, shift, answers, read_at)
     VALUES ($1, $2, $3, 'k', 1, $4, $5, 1, $6::jsonb, now()) RETURNING id`,
    [batchId, sheetNo, randomUUID(), status, rollOf(n), JSON.stringify(ANSWERS)],
  );
  return res.rows[0].id;
}

function reviewer() {
  return h.tokenFor('rev-1', 'reviewer');
}

function startWorkers() {
  const workers = h.scan.startWorkers();
  closers.push(() => workers.close());
}

async function openItems() {
  const res = await h.api('GET', '/admin/review', { token: reviewer() });
  return res.json as any[];
}

async function auditOk() {
  const audit = await h.api('GET', '/admin/audit/scans', { token: h.adminToken() });
  expect(audit.json).toMatchObject({ ok: true, readSheetsOfAbsentCandidates: [] });
}

async function auditHolds() {
  const audit = await h.api('GET', '/admin/audit/scans', { token: h.adminToken() });
  expect(audit.json).toMatchObject({
    readSheetsOfAbsentCandidates: [],
    reviewSheetsWithoutOpenItem: [],
    openItemsOnNonReviewSheets: [],
  });
}

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parikshahub-absent-'));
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

describe('scenario 15: a sheet for a candidate marked absent is flagged, not scored', () => {
  it('holds a sheet that arrives after the absent mark and keeps every other sheet moving', async () => {
    await seedCandidates(1, 6);
    await h.markAttendance(rollOf(2), 'ABSENT');
    startWorkers();
    await h.hub('hub-1').uploadBatch('B-1', sheets(1, 6));
    await waitFor(async () => {
      const c = await counts();
      return c.READ === 5 && c.REVIEW === 1;
    }, 20000, 'sheets to settle');

    const items = await openItems();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ reason: 'ABSENT_CANDIDATE', rollNo: rollOf(2), status: 'OPEN' });
    const held = await h.pool.query(`SELECT status, answers FROM sheets WHERE roll_no = $1`, [rollOf(2)]);
    expect(held.rows[0].status).toBe('REVIEW');
    expect(held.rows[0].answers).toEqual(ANSWERS);
    await auditOk();
  });

  it('holds a sheet that was already read when the absent mark arrives late, and never scores it', async () => {
    await seedCandidates(1, 3);
    const a = await seedRead(1);
    const b = await seedRead(2);
    const c = await seedRead(3);
    await h.markAttendance(rollOf(2), 'ABSENT');

    expect((await counts()).READ).toBe(2);
    const items = await openItems();
    expect(items.map((i) => [i.sheetId, i.reason])).toEqual([[b, 'ABSENT_CANDIDATE']]);

    const created = await h.api('POST', '/admin/keys/initial', {
      token: h.adminToken(),
      body: { reason: 'official key', shifts: [{ shift: 1, answers: KEY }] },
    });
    expect(created.status).toBe(201);
    expect(await h.marks.scoreAll()).toBe(2);
    const scored = await h.pool.query(`SELECT sheet_id FROM scores ORDER BY sheet_id`);
    expect(scored.rows.map((r) => r.sheet_id).sort()).toEqual([a, c].sort());
    expect((await h.events('SheetSentToReview')).filter((e) => e.payload.reason === 'ABSENT_CANDIDATE')).toHaveLength(1);
    await auditHolds();
  });

  it('a present mark beats an absent mark whichever order they arrive in', async () => {
    await seedCandidates(1, 2);
    await h.markAttendance(rollOf(1), 'ABSENT');
    await h.markAttendance(rollOf(1), 'PRESENT');
    const early = await seedRead(2);
    await h.markAttendance(rollOf(2), 'PRESENT');
    await h.markAttendance(rollOf(2), 'ABSENT');

    const state = await h.pool.query(`SELECT roll_no, status FROM attendance ORDER BY roll_no`);
    expect(state.rows).toEqual([
      { roll_no: rollOf(1), status: 'PRESENT' },
      { roll_no: rollOf(2), status: 'PRESENT' },
    ]);
    expect((await h.pool.query(`SELECT status FROM sheets WHERE id = $1`, [early])).rows[0].status).toBe('READ');

    startWorkers();
    await h.hub('hub-1').uploadBatch('B-1', [sheet(1)]);
    await waitFor(async () => (await counts()).READ === 2, 20000, 'both read');
    expect((await openItems()).length).toBe(0);
    await auditHolds();
  });

  it('the same attendance event delivered twice holds the sheet once', async () => {
    await seedCandidates(1, 1);
    await seedRead(1);
    const delivered = await h.markAttendance(rollOf(1), 'ABSENT', 2);
    expect(delivered).toEqual([true, false]);
    expect((await openItems()).length).toBe(1);
    expect((await h.events('SheetSentToReview')).length).toBe(1);
  });

  it('a reviewer who confirms the candidate was present releases the sheet, and it is scored', async () => {
    await seedCandidates(1, 2);
    const a = await seedRead(1);
    const b = await seedRead(2);
    await h.markAttendance(rollOf(1), 'ABSENT');
    expect((await counts()).READ).toBe(1);
    const [item] = await openItems();
    expect(item?.sheetId).toBe(a);

    const released = await h.api('POST', `/admin/review/${item.id}/release`, {
      token: reviewer(),
      body: { note: 'invigilator confirms she sat the paper' },
    });
    expect(released.status).toBe(200);
    expect(released.json).toMatchObject({ sheetId: a, rollNo: rollOf(1) });
    expect((await counts()).READ).toBe(2);
    const again = await h.api('POST', `/admin/review/${item.id}/release`, { token: reviewer(), body: {} });
    expect(again.status).toBe(409);

    const mark = await h.pool.query(`SELECT status, source FROM attendance WHERE roll_no = $1`, [rollOf(1)]);
    expect(mark.rows[0]).toEqual({ status: 'PRESENT', source: 'REVIEW' });
    await h.markAttendance(rollOf(1), 'ABSENT');
    expect((await counts()).READ).toBe(2);
    expect((await openItems()).length).toBe(0);

    await h.api('POST', '/admin/keys/initial', {
      token: h.adminToken(),
      body: { reason: 'official key', shifts: [{ shift: 1, answers: KEY }] },
    });
    expect(await h.marks.scoreAll()).toBe(2);
    const scored = await h.pool.query(`SELECT sheet_id FROM scores`);
    expect(scored.rows.map((r) => r.sheet_id).sort()).toEqual([a, b].sort());
    await auditHolds();
  });

  it('a reviewer can reject a held sheet and it stays out of scoring for good', async () => {
    await seedCandidates(1, 1);
    const a = await seedRead(1);
    await h.markAttendance(rollOf(1), 'ABSENT');
    const [item] = await openItems();
    const rejected = await h.api('POST', `/admin/review/${item.id}/reject`, {
      token: reviewer(),
      body: { reason: 'candidate was absent, sheet belongs to someone else' },
    });
    expect(rejected.status).toBe(200);
    expect((await h.pool.query(`SELECT status FROM sheets WHERE id = $1`, [a])).rows[0].status).toBe('REJECTED');
    expect((await h.pool.query(`SELECT status FROM attendance WHERE roll_no = $1`, [rollOf(1)])).rows[0].status).toBe('ABSENT');
    await auditHolds();
  });

  it('entering the sheet by hand also confirms the candidate was present', async () => {
    await seedCandidates(1, 1);
    await seedRead(1);
    await h.markAttendance(rollOf(1), 'ABSENT');
    const [item] = await openItems();
    const res = await h.api('POST', `/admin/review/${item.id}/resolve`, {
      token: reviewer(),
      body: { rollNo: rollOf(1), answers: ANSWERS },
    });
    expect(res.status).toBe(200);
    expect((await h.pool.query(`SELECT status FROM attendance WHERE roll_no = $1`, [rollOf(1)])).rows[0].status).toBe('PRESENT');
    expect((await counts()).READ).toBe(1);
  });

  it('release only works on a sheet held for an absent candidate', async () => {
    await seedCandidates(1, 1);
    const stuck = await seedRead(1, 'REVIEW');
    await h.pool.query(`INSERT INTO review_items (sheet_id, reason, detail) VALUES ($1, 'SMUDGED_MARKS', 'two marks')`, [stuck]);
    const [item] = await openItems();
    const res = await h.api('POST', `/admin/review/${item.id}/release`, { token: reviewer(), body: {} });
    expect(res.status).toBe(422);
    expect((await h.api('POST', '/admin/review/999999/release', { token: reviewer(), body: {} })).status).toBe(404);
  });

  it('a held sheet blocks normalisation until a person decides', async () => {
    await seedCandidates(1, 2);
    await seedRead(1);
    await seedRead(2);
    await h.markAttendance(rollOf(2), 'ABSENT');
    const open = await h.pool.query(
      `SELECT count(*)::int AS n FROM sheets WHERE status IN ('RECEIVED', 'REVIEW', 'QUARANTINED')`,
    );
    expect(open.rows[0].n).toBe(1);
  });

  it('absent marks and sheet reads at the same instant never leave a read sheet for an absent candidate', async () => {
    const total = 40;
    await seedCandidates(1, total);
    startWorkers();
    const rolls = Array.from({ length: total }, (_, i) => rollOf(1 + i));
    await Promise.all([
      h.hub('hub-1').uploadBatch('B-1', sheets(1, total), { concurrency: 8 }),
      Promise.all(rolls.map((roll) => h.markAttendance(roll, 'ABSENT'))),
    ]);
    await waitFor(async () => {
      const c = await counts();
      return c.RECEIVED === 0 && c.REVIEW === total;
    }, 30000, 'every sheet held');
    expect((await counts()).READ).toBe(0);
    expect((await openItems()).length).toBe(total);
    await auditOk();
  });
});

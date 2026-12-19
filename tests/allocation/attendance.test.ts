import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { FsObjectStore } from '../../src/common/objectStore.js';
import { startAllocationHarness, type AllocationHarness } from '../helpers/allocationHarness.js';

let dir: string;
let h: AllocationHarness;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parikshahub-attendance-'));
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  h = await startAllocationHarness({ store: new FsObjectStore(dir) });
  await h.resetState();
});

afterEach(async () => {
  await h.close();
});

interface Seeded {
  ids: string[];
  rolls: string[];
  centreOf: string[];
}

async function seed(n: number): Promise<Seeded> {
  await h.addCentre('c0', 'A', [{ shift: 1, seats: 10 }]);
  await h.addCentre('c1', 'A', [{ shift: 1, seats: 10 }]);
  const ids: string[] = [];
  for (let i = 0; i < n; i += 1) {
    ids.push(await h.addApplicant({ prefs: ['A', 'B', 'C'] }));
  }
  const run = await h.service.runFull();
  expect(run.assigned).toBe(n);
  await h.pool.query(`INSERT INTO roll_numbers (applicant_id) SELECT applicant_id FROM seat_assignments ORDER BY applicant_id`);
  const rows = await h.pool.query(
    `SELECT sa.applicant_id, 'PH26' || lpad(r.roll_no::text, 7, '0') AS roll, s.centre_id
     FROM seat_assignments sa JOIN roll_numbers r ON r.applicant_id = sa.applicant_id JOIN slots s ON s.id = sa.slot_id
     ORDER BY r.roll_no`,
  );
  return {
    ids: rows.rows.map((r) => r.applicant_id),
    rolls: rows.rows.map((r) => r.roll),
    centreOf: rows.rows.map((r) => r.centre_id),
  };
}

function hubToken(hub: string) {
  return h.tokenFor(hub, 'hub');
}

function send(hub: string, batchId: string, records: object[], token = hubToken(hub)) {
  return h.api('POST', `/hubs/${hub}/attendance`, { token, body: { batchId, records } });
}

function minutesAgo(m: number): string {
  return new Date(Date.now() - m * 60000).toISOString();
}

describe('scenario 15: attendance recorded offline and uploaded late', () => {
  it('records a batch that arrives hours late, marks it late and keeps the scan time', async () => {
    const s = await seed(4);
    const scanned = minutesAgo(300);
    const res = await send('hub-1', 'b1', s.rolls.map((roll, i) => ({ recordId: `r${i}`, rollNo: roll, centreId: s.centreOf[i], scannedAt: scanned })));
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ received: 4, recorded: 4, duplicates: 0, conflicts: 0, flagged: 0, late: 4 });
    const stored = await h.pool.query(`SELECT scanned_at, received_at, late FROM attendance_records ORDER BY record_id`);
    expect(stored.rows.every((r) => r.late === true)).toBe(true);
    expect(stored.rows.every((r) => new Date(r.scanned_at).toISOString() === scanned)).toBe(true);
    expect(new Date(stored.rows[0].received_at).getTime()).toBeGreaterThan(Date.now() - 60000);

    const events = await h.events('AttendanceRecorded');
    expect(events.length).toBe(4);
    expect(events[0]?.payload).toMatchObject({ late: true, flag: null, hubId: 'hub-1' });
  });

  it('does not count on time scans as late', async () => {
    const s = await seed(2);
    const res = await send('hub-1', 'b1', [{ recordId: 'a', rollNo: s.rolls[0], centreId: s.centreOf[0], scannedAt: minutesAgo(5) }]);
    expect(res.json).toMatchObject({ recorded: 1, late: 0 });
  });

  it('is safe to send again: the same batch twice, and a batch with repeated records inside it', async () => {
    const s = await seed(3);
    const records = s.rolls.map((roll, i) => ({ recordId: `r${i}`, rollNo: roll, centreId: s.centreOf[i], scannedAt: minutesAgo(200) }));
    const first = await send('hub-1', 'b1', records);
    expect(first.json.recorded).toBe(3);
    const again = await send('hub-1', 'b1', records);
    expect(again.json).toMatchObject({ received: 3, recorded: 0, duplicates: 3, conflicts: 0 });
    const resentUnderNewBatch = await send('hub-1', 'b2', [...records, records[0]]);
    expect(resentUnderNewBatch.json).toMatchObject({ recorded: 0, duplicates: 4 });
    const count = await h.pool.query(`SELECT count(*)::int AS n FROM attendance_records`);
    expect(count.rows[0].n).toBe(3);
    expect((await h.events('AttendanceRecorded')).length).toBe(3);
  });

  it('refuses to overwrite a record id that is reused for a different scan', async () => {
    const s = await seed(2);
    await send('hub-1', 'b1', [{ recordId: 'same', rollNo: s.rolls[0], centreId: s.centreOf[0], scannedAt: minutesAgo(100) }]);
    const reuse = await send('hub-1', 'b2', [{ recordId: 'same', rollNo: s.rolls[1], centreId: s.centreOf[1], scannedAt: minutesAgo(100) }]);
    expect(reuse.json).toMatchObject({ recorded: 0, conflicts: 1 });
    const stored = await h.pool.query(`SELECT roll_no FROM attendance_records WHERE record_id = 'same'`);
    expect(stored.rows[0].roll_no).toBe(s.rolls[0]);
  });

  it('keeps a scan for a wrong centre, an unknown roll number and an unseated candidate, and flags each', async () => {
    const s = await seed(2);
    const other = s.centreOf[0] === 'c0' ? 'c1' : 'c0';
    const lonely = await h.addApplicant({ prefs: ['Z', 'Z', 'Z'] });
    await h.pool.query(`INSERT INTO roll_numbers (applicant_id) VALUES ($1)`, [lonely]);
    const lonelyRoll = (await h.pool.query(`SELECT 'PH26' || lpad(roll_no::text, 7, '0') AS r FROM roll_numbers WHERE applicant_id = $1`, [lonely])).rows[0].r;
    const res = await send('hub-1', 'b1', [
      { recordId: 'w', rollNo: s.rolls[0], centreId: other, scannedAt: minutesAgo(10) },
      { recordId: 'u', rollNo: 'PH269999999', centreId: 'c0', scannedAt: minutesAgo(10) },
      { recordId: 'n', rollNo: lonelyRoll, centreId: 'c0', scannedAt: minutesAgo(10) },
      { recordId: 'ok', rollNo: s.rolls[1], centreId: s.centreOf[1], scannedAt: minutesAgo(10) },
    ]);
    expect(res.json).toMatchObject({ received: 4, recorded: 4, flagged: 3 });
    const flags = Object.fromEntries(res.json.notes.map((n: any) => [n.recordId, n.flag]));
    expect(flags).toEqual({ w: 'WRONG_CENTRE', u: 'UNKNOWN_ROLL', n: 'NO_SEAT' });

    const conflicts = await h.api('GET', '/admin/attendance/conflicts', { token: h.adminToken() });
    expect(conflicts.json.flagged.map((f: any) => f.recordId).sort()).toEqual(['n', 'u', 'w']);
    const audit = await h.api('GET', '/admin/audit/attendance', { token: h.adminToken() });
    expect(audit.json).toMatchObject({ ok: true, records: 4 });
  });

  it('finds a candidate scanned at two different centres', async () => {
    const s = await seed(2);
    await send('hub-1', 'b1', [{ recordId: 'a', rollNo: s.rolls[0], centreId: 'c0', scannedAt: minutesAgo(90) }]);
    await send('hub-2', 'b9', [{ recordId: 'b', rollNo: s.rolls[0], centreId: 'c1', scannedAt: minutesAgo(80) }]);
    const conflicts = await h.api('GET', '/admin/attendance/conflicts', { token: h.adminToken() });
    expect(conflicts.json.atMoreThanOneCentre).toEqual([{ rollNo: s.rolls[0], centres: ['c0', 'c1'], records: 2 }]);
  });

  it('counts present and absent per centre from the seats, even for candidates scanned late', async () => {
    const s = await seed(6);
    const present = [0, 1, 2, 4];
    const records = present.map((i) => ({ recordId: `r${i}`, rollNo: s.rolls[i], centreId: s.centreOf[i], scannedAt: minutesAgo(400) }));
    await send('hub-1', 'b1', records);
    await send('hub-1', 'b2', [{ recordId: 'extra', rollNo: s.rolls[0], centreId: s.centreOf[0], scannedAt: minutesAgo(399) }]);
    const sum = await h.api('GET', '/admin/attendance/summary', { token: h.adminToken() });
    expect(sum.status).toBe(200);
    expect(sum.json).toMatchObject({ records: 5, candidatesSeen: 4, allocated: 6, present: 4, absent: 2, lateRecords: 5, flaggedRecords: 0 });
    expect(sum.json.slots.reduce((n: number, x: any) => n + x.allocated, 0)).toBe(6);
  });

  it('never touches seats, cards or anything already published', async () => {
    const s = await seed(3);
    const before = await h.pool.query(`SELECT applicant_id, slot_id FROM seat_assignments ORDER BY applicant_id`);
    await send('hub-1', 'b1', [{ recordId: 'x', rollNo: s.rolls[0], centreId: 'c9', scannedAt: minutesAgo(500) }]);
    const after = await h.pool.query(`SELECT applicant_id, slot_id FROM seat_assignments ORDER BY applicant_id`);
    expect(after.rows).toEqual(before.rows);
  });

  it('lets only the hub itself or an admin upload, and rejects malformed batches', async () => {
    const s = await seed(1);
    const good = [{ recordId: 'a', rollNo: s.rolls[0], centreId: s.centreOf[0], scannedAt: minutesAgo(5) }];
    expect((await send('hub-1', 'b', good, h.tokenFor('hub-2', 'hub'))).status).toBe(403);
    expect((await send('hub-1', 'b', good, h.tokenFor('someone', 'candidate'))).status).toBe(403);
    expect((await h.api('POST', '/hubs/hub-1/attendance', { body: { batchId: 'b', records: good } })).status).toBe(401);
    expect((await send('hub-1', 'b', good, h.adminToken())).status).toBe(200);
    expect((await send('hub-1', 'b', [])).status).toBe(400);
    expect((await send('hub-1', 'b', [{ recordId: 'z', rollNo: 'bad', centreId: 'c0', scannedAt: minutesAgo(5) }])).status).toBe(400);
    expect((await send('hub-1', 'b', [{ recordId: 'z', rollNo: s.rolls[0], centreId: 'c0', scannedAt: 'yesterday' }])).status).toBe(400);
    expect((await h.api('GET', '/admin/attendance/summary', { token: hubToken('hub-1') })).status).toBe(403);
  });
});

describe('scenario 15: a candidate marked absent', () => {
  it('stores the absent mark, announces it, and counts it apart from candidates with no record', async () => {
    const s = await seed(4);
    const res = await send('hub-1', 'b1', [
      { recordId: 'a0', rollNo: s.rolls[0], centreId: s.centreOf[0], scannedAt: minutesAgo(200), status: 'ABSENT' },
      { recordId: 'a1', rollNo: s.rolls[1], centreId: s.centreOf[1], scannedAt: minutesAgo(200), status: 'PRESENT' },
      { recordId: 'a2', rollNo: s.rolls[2], centreId: s.centreOf[2], scannedAt: minutesAgo(200) },
    ]);
    expect(res.json).toMatchObject({ recorded: 3, conflicts: 0 });
    const stored = await h.pool.query(`SELECT record_id, status FROM attendance_records ORDER BY record_id`);
    expect(stored.rows).toEqual([
      { record_id: 'a0', status: 'ABSENT' },
      { record_id: 'a1', status: 'PRESENT' },
      { record_id: 'a2', status: 'PRESENT' },
    ]);
    const events = await h.events('AttendanceRecorded');
    expect(events.map((e) => [e.payload.recordId, e.payload.status]).sort()).toEqual([
      ['a0', 'ABSENT'],
      ['a1', 'PRESENT'],
      ['a2', 'PRESENT'],
    ]);
    const summary = await h.api('GET', '/admin/attendance/summary', { token: h.adminToken() });
    expect(summary.json).toMatchObject({ allocated: 4, present: 2, markedAbsent: 1, absent: 2 });
  });

  it('a present mark wins over an absent one whichever order they arrive in, and the clash is listed', async () => {
    const s = await seed(2);
    await send('hub-1', 'b1', [{ recordId: 'x1', rollNo: s.rolls[0], centreId: s.centreOf[0], scannedAt: minutesAgo(300), status: 'ABSENT' }]);
    await send('hub-1', 'b2', [{ recordId: 'x2', rollNo: s.rolls[0], centreId: s.centreOf[0], scannedAt: minutesAgo(100), status: 'PRESENT' }]);
    await send('hub-1', 'b3', [{ recordId: 'y1', rollNo: s.rolls[1], centreId: s.centreOf[1], scannedAt: minutesAgo(100), status: 'PRESENT' }]);
    await send('hub-1', 'b4', [{ recordId: 'y2', rollNo: s.rolls[1], centreId: s.centreOf[1], scannedAt: minutesAgo(300), status: 'ABSENT' }]);
    const summary = await h.api('GET', '/admin/attendance/summary', { token: h.adminToken() });
    expect(summary.json).toMatchObject({ allocated: 2, present: 2, markedAbsent: 0, absent: 0 });
    const conflicts = await h.api('GET', '/admin/attendance/conflicts', { token: h.adminToken() });
    expect(conflicts.json.markedPresentAndAbsent.map((r: any) => r.rollNo).sort()).toEqual([...s.rolls].sort());
  });

  it('refuses to reuse a record id with a different status, and keeps working for callers that send no status', async () => {
    const s = await seed(1);
    const when = minutesAgo(100);
    const base = { recordId: 'same', rollNo: s.rolls[0], centreId: s.centreOf[0], scannedAt: when };
    await send('hub-1', 'b1', [base]);
    const flip = await send('hub-1', 'b2', [{ ...base, status: 'ABSENT' }]);
    expect(flip.json).toMatchObject({ recorded: 0, conflicts: 1 });
    const again = await send('hub-1', 'b3', [{ ...base, status: 'PRESENT' }]);
    expect(again.json).toMatchObject({ recorded: 0, duplicates: 1 });
    const bad = await send('hub-1', 'b4', [{ ...base, recordId: 'z', status: 'GONE' }]);
    expect(bad.status).toBe(400);
  });
});

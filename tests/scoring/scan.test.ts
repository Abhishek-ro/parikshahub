import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { FsObjectStore } from '../../src/common/objectStore.js';
import { redisUrl } from '../../src/common/services.js';
import { sleep } from '../../src/common/util.js';
import { encodeSheet, type Mark } from '../../src/services/scoring/sheetFormat.js';
import { checksum } from '../../src/simulators/hub.js';
import { rollOf, startScoringHarness, type ScoringHarness } from '../helpers/scoringHarness.js';
import { scoringTestDbUrl } from '../setup/env.js';

let dir: string;
let store: FsObjectStore;
let h: ScoringHarness;
let closers: (() => Promise<void>)[] = [];

const ANSWERS: Mark[] = ['A', 'B', null, 'D', 'C', 'A', 'B', 'B', null, 'D'];

function sheet(n: number, answers: Mark[] = ANSWERS): Buffer {
  return encodeSheet({ roll: rollOf(n), answers });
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

async function sheetIdByRoll(roll: string, status?: string): Promise<string | undefined> {
  const res = await h.pool.query(
    `SELECT id FROM sheets WHERE roll_no = $1 ${status ? `AND status = '${status}'` : ''} ORDER BY received_at LIMIT 1`,
    [roll],
  );
  return res.rows[0]?.id;
}

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parikshahub-scans-'));
  store = new FsObjectStore(dir);
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  h = await startScoringHarness({ store });
  await h.resetState();
});

afterEach(async () => {
  for (const close of closers) {
    await close().catch(() => undefined);
  }
  closers = [];
  await h.close();
});

function startWorkers() {
  const workers = h.scan.startWorkers();
  closers.push(() => workers.close());
  return workers;
}

describe('scenario 7: hub upload, resume and duplicate batches', () => {
  it('resumes from where the connection dropped and sends only what is missing', async () => {
    await seedCandidates(1, 60);
    startWorkers();
    const hub = h.hub('hub-1');
    const all = sheets(1, 60);

    const first = await hub.uploadBatch('B-100', all, { dropConnectionAfter: 25, concurrency: 1 });
    expect(first.lostConnection).toBe(true);
    expect(first.sent).toBe(25);
    const half = await hub.getBatch('B-100');
    expect(half.json.receivedSheetNos).toHaveLength(25);
    expect(half.json.missingSheetNos).toHaveLength(35);
    expect(half.json.complete).toBe(false);

    const second = await hub.uploadBatch('B-100', all, { concurrency: 3 });
    expect(second.alreadyThere).toBe(25);
    expect(second.sent).toBe(35);
    expect(second.duplicatesAnswered).toBe(0);

    await waitFor(async () => (await counts()).READ === 60, 20000, 'all sheets read');
    const done = await hub.getBatch('B-100');
    expect(done.json.complete).toBe(true);
    expect(await h.events('SheetReceived')).toHaveLength(60);
    expect(await h.events('SheetRead')).toHaveLength(60);
    const audit = await h.api('GET', '/admin/audit/scans', { token: h.adminToken() });
    expect(audit.json.ok).toBe(true);
    expect(audit.json.stuckReceived).toBe(0);
  });

  it('does nothing at all when the same batch is uploaded a second time', async () => {
    await seedCandidates(1, 20);
    startWorkers();
    const hub = h.hub('hub-1');
    const all = sheets(1, 20);
    await hub.uploadBatch('B-200', all);
    await waitFor(async () => (await counts()).READ === 20, 15000, 'first pass');
    const eventsBefore = (await h.events('SheetRead')).length;

    const again = await hub.uploadBatch('B-200', all);
    expect(again.alreadyThere).toBe(20);
    expect(again.sent).toBe(0);

    for (let i = 0; i < all.length; i += 1) {
      const res = await hub.putSheet('B-200', i + 1, all[i] as Buffer);
      expect(res.status).toBe(200);
      expect(res.json.duplicate).toBe(true);
    }
    await sleep(300);
    expect((await h.events('SheetReceived')).length).toBe(20);
    expect((await h.events('SheetRead')).length).toBe(eventsBefore);
    expect((await counts()).READ).toBe(20);
  });

  it('does not store the same scan twice when a hub re-sends it under a new batch id', async () => {
    await seedCandidates(1, 10);
    startWorkers();
    const hub = h.hub('hub-1');
    const all = sheets(1, 10);
    await hub.uploadBatch('B-300', all);
    await hub.openBatch('B-300-RETRY', 10);
    for (let i = 0; i < all.length; i += 1) {
      const res = await hub.putSheet('B-300-RETRY', i + 1, all[i] as Buffer);
      expect(res.status).toBe(200);
      expect(res.json.duplicate).toBe(true);
      expect(res.json.duplicateOf).toBeTruthy();
    }
    await waitFor(async () => (await counts()).READ === 10, 15000, 'sheets read');
    const total = await h.pool.query('SELECT count(*)::int AS n FROM sheets');
    expect(total.rows[0].n).toBe(10);
    const dupes = await h.pool.query('SELECT count(*)::int AS n FROM sheet_duplicates');
    expect(dupes.rows[0].n).toBe(10);
    expect((await h.events('SheetReceived')).length).toBe(10);
  });

  it('keeps one row when the same sheet arrives many times at once', async () => {
    await seedCandidates(1, 1);
    const hub = h.hub('hub-1');
    await hub.openBatch('B-400', 1);
    const bytes = sheet(1);
    const results = await Promise.all(Array.from({ length: 20 }, () => hub.putSheet('B-400', 1, bytes)));
    expect(results.filter((r) => r.status !== 200 && r.status !== 201).map((r) => [r.status, r.json])).toEqual([]);
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 200)).toHaveLength(19);
    const rows = await h.pool.query('SELECT count(*)::int AS n FROM sheets');
    expect(rows.rows[0].n).toBe(1);
    expect((await h.events('SheetReceived')).length).toBe(1);
  });

  it('refuses bytes that do not match the checksum, and the hub fixes it by sending again', async () => {
    await seedCandidates(1, 12);
    startWorkers();
    const hub = h.hub('hub-1');
    await hub.openBatch('B-500', 12);
    const bytes = sheet(1);
    const damaged = Buffer.from(bytes);
    damaged[10] = (damaged[10] ?? 0) ^ 1;
    const bad = await hub.putSheet('B-500', 1, bytes, { sendBytes: damaged });
    expect(bad.status).toBe(422);
    expect(bad.json.code).toBe('checksum_mismatch');
    const noHeader = await hub.putSheet('B-500', 1, bytes, { claimedChecksum: null });
    expect(noHeader.status).toBe(422);
    expect(noHeader.json.code).toBe('checksum_required');
    const none = await h.pool.query('SELECT count(*)::int AS n FROM sheets');
    expect(none.rows[0].n).toBe(0);

    const summary = await hub.uploadBatch('B-500', sheets(1, 12), {
      flipBitOnFirstTry: (n) => n % 3 === 0,
    });
    expect(summary.rejectedForChecksum).toBe(4);
    expect(summary.sent).toBe(12);
    await waitFor(async () => (await counts()).READ === 12, 15000, 'sheets read');
  });

  it('refuses different content for a sheet number that is already filled and keeps the first', async () => {
    await seedCandidates(1, 2);
    const hub = h.hub('hub-1');
    await hub.openBatch('B-600', 5);
    const first = await hub.putSheet('B-600', 1, sheet(1));
    expect(first.status).toBe(201);
    const second = await hub.putSheet('B-600', 1, sheet(2));
    expect(second.status).toBe(409);
    expect(second.json.code).toBe('sheet_conflict');
    const kept = await h.pool.query('SELECT content_hash FROM sheets');
    expect(kept.rows).toEqual([{ content_hash: checksum(sheet(1)) }]);
  });

  it('only lets a hub use its own batches', async () => {
    const hub1 = h.hub('hub-1');
    await hub1.openBatch('B-700', 2);
    const otherHubToken = h.tokenFor('hub-2', 'hub');
    const crossed = await h.api('GET', '/hubs/hub-1/batches/B-700', { token: otherHubToken });
    expect(crossed.status).toBe(403);
    const candidate = await h.api('GET', '/hubs/hub-1/batches/B-700', { token: h.tokenFor('x', 'candidate') });
    expect(candidate.status).toBe(403);
    const anon = await h.api('GET', '/hubs/hub-1/batches/B-700');
    expect(anon.status).toBe(401);
    const missing = await hub1.putSheet('NOPE', 1, sheet(1));
    expect(missing.status).toBe(404);
    const sameName = await h.hub('hub-2').getBatch('B-700');
    expect(sameName.status).toBe(404);
    const conflict = await hub1.openBatch('B-700', 3);
    expect(conflict.status).toBe(409);
    const again = await hub1.openBatch('B-700', 2);
    expect(again.status).toBe(200);
  });

  it('survives a reader killed with kill -9 and finishes every sheet once', async () => {
    const total = 150;
    await seedCandidates(1, total);
    const hub = h.hub('hub-1');
    await hub.uploadBatch('B-800', sheets(1, total));
    expect((await counts()).RECEIVED).toBe(total);

    const child = spawn(process.execPath, ['--import', 'tsx', 'src/services/scoring/scanWorker.ts'], {
      env: {
        ...process.env,
        SCORING_DB_URL: scoringTestDbUrl(),
        REDIS_URL: redisUrl(),
        OBJECT_STORE: `fs:${dir}`,
        SCAN_QUEUE_PREFIX: h.queuePrefix,
        SCAN_CRASH_AFTER: '40',
        SCAN_LOCK_MS: '2000',
        SCAN_STALL_MS: '1000',
        SCAN_CONCURRENCY: '4',
        SCAN_READ_DELAY_MS: '5',
        SCAN_REQUEUE_AFTER_MS: '3600000',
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

    const afterCrash = await counts();
    expect(afterCrash.READ).toBeGreaterThanOrEqual(40);
    expect(afterCrash.READ).toBeLessThan(total);
    expect(afterCrash.RECEIVED).toBeGreaterThan(0);

    startWorkers();
    await waitFor(async () => (await counts()).READ === total, 30000, 'survivor to finish');
    const reads = await h.events('SheetRead');
    expect(reads).toHaveLength(total);
    expect(new Set(reads.map((e) => e.aggregate_id)).size).toBe(total);
    const audit = await h.api('GET', '/admin/audit/scans', { token: h.adminToken() });
    expect(audit.json.ok).toBe(true);
  }, 60000);

  it('rebuilds the queue from the database when the queued jobs are lost', async () => {
    await seedCandidates(1, 50);
    await h.hub('hub-1').uploadBatch('B-900', sheets(1, 50));
    await h.clearQueue();
    const requeued = await h.scan.requeueReceived();
    expect(requeued).toBe(50);
    startWorkers();
    await waitFor(async () => (await counts()).READ === 50, 20000, 'rebuilt jobs to finish');
    expect((await h.events('SheetRead')).length).toBe(50);
  });

  it('takes a few hundred sheets from several hubs at once and reads them all', async () => {
    const total = 600;
    await seedCandidates(1, total);
    startWorkers();
    const started = Date.now();
    const parts = [0, 1, 2].map((p) => sheets(1 + p * 200, 200));
    await Promise.all(
      parts.map((part, p) => h.hub(`hub-${p + 1}`).uploadBatch(`B-${p}`, part, { concurrency: 6 })),
    );
    const uploaded = Date.now() - started;
    await waitFor(async () => (await counts()).READ === total, 40000, 'all sheets read');
    const elapsed = Date.now() - started;
    console.log(`scan ingest: ${total} sheets uploaded in ${uploaded} ms, all read in ${elapsed} ms`);
    const audit = await h.api('GET', '/admin/audit/scans', { token: h.adminToken() });
    expect(audit.json.ok).toBe(true);
    expect(audit.json.sheets).toBe(total);
  }, 60000);
});

describe('scenario 8: the review queue for unreadable sheets', () => {
  it('sends unreadable sheets to review while every other sheet keeps going', async () => {
    await seedCandidates(1, 30);
    startWorkers();
    const batch = sheets(1, 30);
    batch[4] = encodeSheet({ roll: null, answers: ANSWERS });
    batch[9] = encodeSheet({ roll: rollOf(10), answers: ['A', '?', 'B', '?', null, 'C', 'D', 'A', 'B', 'C'] });
    batch[14] = encodeSheet({ roll: rollOf(9999), answers: ANSWERS });
    await h.hub('hub-1').uploadBatch('B-10', batch);
    await waitFor(async () => {
      const c = await counts();
      return c.READ === 27 && c.REVIEW === 3;
    }, 20000, 'sheets to settle');

    const open = await h.api('GET', '/admin/review', { token: h.tokenFor('rev-1', 'reviewer') });
    expect(open.status).toBe(200);
    expect(open.json.map((r: any) => r.reason).sort()).toEqual(['ROLL_UNREADABLE', 'SMUDGED_MARKS', 'UNKNOWN_ROLL']);
    const byReason = Object.fromEntries(open.json.map((r: any) => [r.reason, r]));
    const reviewer = h.tokenFor('rev-1', 'reviewer');

    const unknownFirst = await h.api('POST', `/admin/review/${byReason.UNKNOWN_ROLL.id}/resolve`, {
      token: reviewer,
      body: { rollNo: rollOf(8888), answers: ANSWERS },
    });
    expect(unknownFirst.status).toBe(422);
    const fixedRoll = await h.api('POST', `/admin/review/${byReason.ROLL_UNREADABLE.id}/resolve`, {
      token: reviewer,
      body: { rollNo: rollOf(5), answers: ANSWERS },
    });
    expect(fixedRoll.status).toBe(200);
    const wrongPerson = await h.api('POST', `/admin/review/${byReason.UNKNOWN_ROLL.id}/resolve`, {
      token: reviewer,
      body: { rollNo: rollOf(1), answers: ANSWERS },
    });
    expect(wrongPerson.status).toBe(409);
    const rejected = await h.api('POST', `/admin/review/${byReason.SMUDGED_MARKS.id}/reject`, {
      token: reviewer,
      body: { reason: 'too smudged, candidate to be re-examined' },
    });
    expect(rejected.status).toBe(200);
    const again = await h.api('POST', `/admin/review/${byReason.SMUDGED_MARKS.id}/reject`, {
      token: reviewer,
      body: { reason: 'second try' },
    });
    expect(again.status).toBe(409);
    const unknownReject = await h.api('POST', `/admin/review/${byReason.UNKNOWN_ROLL.id}/reject`, {
      token: reviewer,
      body: { reason: 'roll number does not exist' },
    });
    expect(unknownReject.status).toBe(200);

    const c = await counts();
    expect(c).toMatchObject({ READ: 28, REVIEW: 0, REJECTED: 2 });
    const manual = await h.pool.query(`SELECT source, roll_no FROM sheets WHERE source = 'MANUAL'`);
    expect(manual.rows).toEqual([{ source: 'MANUAL', roll_no: rollOf(5) }]);
    expect((await h.events('SheetSentToReview')).length).toBe(3);
    const audit = await h.api('GET', '/admin/audit/scans', { token: h.adminToken() });
    expect(audit.json.ok).toBe(true);
  });

  it('keeps the first sheet for a candidate and puts a second image of the same roll number in review', async () => {
    await seedCandidates(1, 3);
    startWorkers();
    const hub = h.hub('hub-1');
    await hub.openBatch('B-20', 3);
    await hub.putSheet('B-20', 1, sheet(2));
    await waitFor(async () => (await counts()).READ === 1, 10000, 'first sheet read');
    const second = encodeSheet({ roll: rollOf(2), answers: ['D', 'D', 'D', 'D', 'D', 'D', 'D', 'D', 'D', 'D'] });
    await hub.putSheet('B-20', 2, second);
    await waitFor(async () => (await counts()).REVIEW === 1, 10000, 'second sheet in review');

    const firstId = await sheetIdByRoll(rollOf(2), 'READ');
    const item = await h.pool.query(`SELECT reason, related_sheet_id FROM review_items`);
    expect(item.rows).toEqual([{ reason: 'CONFLICT', related_sheet_id: firstId }]);
    const answers = await h.pool.query(`SELECT answers FROM sheets WHERE status = 'READ'`);
    expect(answers.rows[0].answers).toEqual(ANSWERS);

    const open = await h.api('GET', '/admin/review', { token: h.adminToken() });
    const blocked = await h.api('POST', `/admin/review/${open.json[0].id}/resolve`, {
      token: h.adminToken(),
      body: { rollNo: rollOf(2), answers: ANSWERS },
    });
    expect(blocked.status).toBe(409);
    expect(blocked.json.code).toBe('roll_has_sheet');
  });

  it('ends with exactly one read sheet when two images of one roll number arrive together', async () => {
    await seedCandidates(1, 1);
    startWorkers();
    const hub = h.hub('hub-1');
    await hub.openBatch('B-30', 2);
    const other = encodeSheet({ roll: rollOf(1), answers: ['B', 'B', 'B', 'B', 'B', 'B', 'B', 'B', 'B', 'B'] });
    await Promise.all([hub.putSheet('B-30', 1, sheet(1)), hub.putSheet('B-30', 2, other)]);
    await waitFor(async () => {
      const c = await counts();
      return c.READ === 1 && c.REVIEW === 1;
    }, 10000, 'one read, one in review');
    const audit = await h.api('GET', '/admin/audit/scans', { token: h.adminToken() });
    expect(audit.json.ok).toBe(true);
  });
});

describe('scenario 16: a corrupt file in the queue', () => {
  it('retries a corrupt sheet with back-off, then quarantines it with an alert, and nothing else waits', async () => {
    await h.close();
    h = await startScoringHarness({ store, scanConfig: { backoffMs: 300, maxAttempts: 4 } });
    await h.resetState();
    await seedCandidates(1, 40);
    startWorkers();
    const batch = sheets(1, 40);
    const truncated = batch[6] as Buffer;
    batch[6] = truncated.subarray(0, truncated.length - 12);
    batch[21] = Buffer.from('this is not a scan at all, just bytes');
    await h.hub('hub-1').uploadBatch('B-40', batch);

    await waitFor(async () => (await counts()).READ === 38, 15000, 'the readable sheets to be read');
    expect((await counts()).QUARANTINED).toBe(0);

    await waitFor(async () => (await counts()).QUARANTINED === 2, 20000, 'quarantine');
    const rows = await h.pool.query(`SELECT attempts, last_error FROM sheets WHERE status = 'QUARANTINED'`);
    expect(rows.rows).toHaveLength(2);
    for (const row of rows.rows) {
      expect(row.attempts).toBe(4);
      expect(row.last_error).toBeTruthy();
    }
    const alerts = await h.events('SheetQuarantined');
    expect(alerts).toHaveLength(2);
    expect(alerts[0]?.payload.attempts).toBe(4);
    const audit = await h.api('GET', '/admin/audit/scans', { token: h.adminToken() });
    expect(audit.json.ok).toBe(true);
    expect((await h.events('SheetRead')).length).toBe(38);
  }, 60000);

  it('does not read a sheet again once it is quarantined, even if the sweeper queues it', async () => {
    await seedCandidates(1, 2);
    const bad = Buffer.from('garbage bytes that are not a scan');
    const hub = h.hub('hub-1');
    await hub.openBatch('B-50', 2);
    await hub.putSheet('B-50', 1, bad);
    startWorkers();
    await waitFor(async () => (await counts()).QUARANTINED === 1, 15000, 'quarantine');
    await h.scan.requeueReceived();
    await sleep(300);
    expect((await h.events('SheetQuarantined')).length).toBe(1);
    expect((await counts()).QUARANTINED).toBe(1);
  });
});

describe('candidates built from admit card events', () => {
  it('keeps the newest admit card version and ignores a repeated or older event', async () => {
    await h.addCandidate(rollOf(1), 1, 1);
    await h.addCandidate(rollOf(1), 2, 2);
    await h.addCandidate(rollOf(1), 3, 1);
    const row = await h.pool.query(`SELECT shift, card_version FROM candidates WHERE roll_no = $1`, [rollOf(1)]);
    expect(row.rows).toEqual([{ shift: 2, card_version: 2 }]);
  });
});

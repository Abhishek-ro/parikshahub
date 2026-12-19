import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { FsObjectStore } from '../../src/common/objectStore.js';
import { redisUrl } from '../../src/common/services.js';
import { sleep } from '../../src/common/util.js';
import { allocationTestDbUrl } from '../setup/env.js';
import { startAllocationHarness, type AllocationHarness } from '../helpers/allocationHarness.js';

let dir: string;
let store: FsObjectStore;
let h: AllocationHarness;
let closers: (() => Promise<void>)[] = [];

async function waitFor(check: () => Promise<boolean>, timeoutMs = 20000, label = 'condition'): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await check()) {
      return;
    }
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function counts() {
  const res = await h.pool.query(`SELECT status, count(*)::int AS n FROM admit_cards GROUP BY status`);
  const out: Record<string, number> = { PENDING: 0, READY: 0, SUPERSEDED: 0 };
  for (const r of res.rows) {
    out[r.status] = r.n;
  }
  return out;
}

async function seedAllocated(n: number, centres = 2): Promise<string[]> {
  for (let c = 0; c < centres; c += 1) {
    await h.addCentre(`c${c}`, 'A', [
      { shift: 1, seats: Math.ceil((n * 1.2) / centres / 2), groundFloorSeats: 2, scribeSeats: 2 },
      { shift: 2, seats: Math.ceil((n * 1.2) / centres / 2), groundFloorSeats: 2, scribeSeats: 2 },
    ]);
  }
  const ids: string[] = [];
  for (let i = 0; i < n; i += 1) {
    ids.push(await h.addApplicant({ prefs: ['A', 'B', 'C'], needsGroundFloor: i === 3, needsScribe: i === 7 }));
  }
  const run = await h.service.runFull();
  expect(run.assigned).toBe(n);
  return ids;
}

function isPdf(body: Buffer | null): boolean {
  return body !== null && body.subarray(0, 5).toString() === '%PDF-';
}

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parikshahub-cards-'));
  store = new FsObjectStore(dir);
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  h = await startAllocationHarness({ store });
  await h.resetState();
});

afterEach(async () => {
  for (const close of closers) {
    await close().catch(() => undefined);
  }
  closers = [];
  await h.close();
});

describe('scenario 4: bulk generation', () => {
  it('generates every card exactly once and does nothing on a second request', async () => {
    const ids = await seedAllocated(250);
    const workers = h.cards.startWorkers('both');
    closers.push(() => workers.close());

    const started = await h.api('POST', '/admin/admit-cards/generate', { token: h.adminToken() });
    expect(started.status).toBe(202);
    expect(started.json.created).toBe(250);
    expect(started.json.chunks).toBe(3);

    await waitFor(async () => (await counts()).READY === 250, 20000, 'all cards ready');
    const progress = await h.api('GET', `/admin/admit-cards/batches/${started.json.batchId}`, {
      token: h.adminToken(),
    });
    expect(progress.json).toMatchObject({ READY: 250, PENDING: 0 });

    const issued = await h.events('AdmitCardIssued');
    expect(issued).toHaveLength(250);
    expect(new Set(issued.map((e) => e.aggregate_id)).size).toBe(250);
    const rolls = await h.pool.query('SELECT count(DISTINCT roll_no)::int AS n FROM roll_numbers');
    expect(rolls.rows[0].n).toBe(250);
    for (const id of ids.slice(0, 20)) {
      expect(isPdf(await store.get(`admit-cards/${id}/v1.pdf`))).toBe(true);
    }

    const again = await h.api('POST', '/admin/admit-cards/generate', { token: h.adminToken() });
    expect(again.json.created).toBe(0);
    expect(await h.events('AdmitCardIssued')).toHaveLength(250);
    const audit = await h.api('GET', '/admin/audit/admit-cards', { token: h.adminToken() });
    expect(audit.json.ok).toBe(true);
    expect(audit.json.pendingCards).toBe(0);
  });

  it('finishes every card once after a worker is killed with kill -9 halfway through', async () => {
    const total = 300;
    await seedAllocated(total);
    const started = await h.api('POST', '/admin/admit-cards/generate', { token: h.adminToken() });
    expect(started.json.created).toBe(total);

    const child = spawn(process.execPath, ['--import', 'tsx', 'src/services/allocation/cardWorker.ts'], {
      env: {
        ...process.env,
        ALLOCATION_DB_URL: allocationTestDbUrl(),
        REDIS_URL: redisUrl(),
        OBJECT_STORE: `fs:${dir}`,
        ADMIT_QUEUE_PREFIX: h.queuePrefix,
        ADMIT_CHUNK_SIZE: String(h.cardConfig.chunkSize),
        ADMIT_CRASH_AFTER: '120',
        ADMIT_LOCK_MS: '2000',
        ADMIT_STALL_MS: '1000',
        ADMIT_PARALLEL: '4',
        ADMIT_BULK_CONCURRENCY: '1',
        ADMIT_WORKER: 'bulk',
        ADMIT_REQUEUE_AFTER_MS: '3600000',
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
    expect(afterCrash.READY).toBeGreaterThanOrEqual(120);
    expect(afterCrash.READY).toBeLessThan(total);
    expect(afterCrash.PENDING).toBeGreaterThan(0);

    const survivor = h.cards.startWorkers('bulk');
    closers.push(() => survivor.close());
    await waitFor(async () => (await counts()).READY === total, 30000, 'survivor to finish the batch');

    const issued = await h.events('AdmitCardIssued');
    expect(issued).toHaveLength(total);
    expect(new Set(issued.map((e) => e.aggregate_id)).size).toBe(total);
    const cardRows = await h.pool.query('SELECT count(*)::int AS n, count(DISTINCT applicant_id)::int AS d FROM admit_cards');
    expect(cardRows.rows[0]).toEqual({ n: total, d: total });
    const missing = await h.pool.query('SELECT applicant_id, object_key FROM admit_cards');
    for (const row of missing.rows) {
      expect(isPdf(await store.get(row.object_key))).toBe(true);
    }
    const audit = await h.api('GET', '/admin/audit/admit-cards', { token: h.adminToken() });
    expect(audit.json.ok).toBe(true);
  }, 60000);

  it('rebuilds the queue from the database when the queued jobs are lost', async () => {
    await seedAllocated(150);
    const started = await h.api('POST', '/admin/admit-cards/generate', { token: h.adminToken() });
    expect(started.json.created).toBe(150);
    await h.cards['deps'].queues.bulk.obliterate({ force: true });

    const requeued = await h.cards.requeuePending();
    expect(requeued.chunks).toBe(2);
    const workers = h.cards.startWorkers('bulk');
    closers.push(() => workers.close());
    await waitFor(async () => (await counts()).READY === 150, 20000, 'rebuilt jobs to finish');
    expect(await h.events('AdmitCardIssued')).toHaveLength(150);
  });
});

describe('scenario 5: urgent reissue is not stuck behind the bulk queue', () => {
  it('finishes an urgent card while a slow bulk batch is still running', async () => {
    await h.close();
    h = await startAllocationHarness({
      store,
      cardConfig: { cardDelayMs: 20, cardParallelism: 1, bulkConcurrency: 1, urgentConcurrency: 1 },
    });
    await h.resetState();
    const ids = await seedAllocated(200);
    const first = ids[0] as string;

    const urgentOnly = h.cards.startWorkers('urgent');
    closers.push(() => urgentOnly.close());
    await h.cards.issueCards({ lane: 'urgent', reason: 'INITIAL', applicantIds: [first] });
    await waitFor(async () => (await counts()).READY === 1, 10000, 'first card');

    const bulkWorkers = h.cards.startWorkers('bulk');
    closers.push(() => bulkWorkers.close());
    await h.api('POST', '/admin/admit-cards/generate', { token: h.adminToken() });
    await waitFor(async () => (await counts()).READY >= 20, 10000, 'bulk to get going');

    const started = Date.now();
    const reissue = await h.api('POST', `/applicants/${first}/admit-card/reissue`, {
      token: h.tokenFor(first, 'candidate'),
      body: { reason: 'PHOTO_UPDATE' },
    });
    expect(reissue.status).toBe(202);
    expect(reissue.json.newVersions).toBe(1);
    await waitFor(async () => {
      const res = await h.pool.query(
        `SELECT 1 FROM admit_cards WHERE applicant_id = $1 AND version = 2 AND status = 'READY'`,
        [first],
      );
      return (res.rowCount ?? 0) === 1;
    }, 10000, 'urgent card');
    const elapsed = Date.now() - started;
    const during = await counts();
    expect(during.PENDING).toBeGreaterThan(50);
    expect(elapsed).toBeLessThan(3000);
  }, 60000);

  it('does not pile up reissues while one is already being made', async () => {
    const ids = await seedAllocated(5);
    const first = ids[0] as string;
    const token = h.tokenFor(first, 'candidate');
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        h.api('POST', `/applicants/${first}/admit-card/reissue`, { token, body: { reason: 'PHOTO_UPDATE' } }),
      ),
    );
    expect(results.every((r) => r.status === 202)).toBe(true);
    const versions = await h.pool.query('SELECT count(*)::int AS n FROM admit_cards WHERE applicant_id = $1', [first]);
    expect(versions.rows[0].n).toBe(1);
  });
});

describe('scenario 6: downloads while cards are being generated', () => {
  it('answers instantly with a generating status and never starts extra work', async () => {
    const ids = await seedAllocated(120);
    const first = ids[0] as string;
    const token = h.tokenFor(first, 'candidate');

    const before = await h.api('GET', `/applicants/${first}/admit-card`, { token });
    expect(before.json.status).toBe('NOT_ISSUED');

    await h.api('POST', '/admin/admit-cards/generate', { token: h.adminToken() });
    const requests = await Promise.all(
      Array.from({ length: 150 }, (_, i) =>
        i % 2 === 0
          ? h.api('GET', `/applicants/${first}/admit-card/download`, { token })
          : h.api('GET', `/applicants/${first}/admit-card`, { token }),
      ),
    );
    expect(requests.every((r) => r.status === 202 || r.status === 200)).toBe(true);
    expect(requests.every((r) => r.json?.status === 'GENERATING')).toBe(true);
    const rows = await h.pool.query('SELECT count(*)::int AS n FROM admit_cards');
    expect(rows.rows[0].n).toBe(120);

    const workers = h.cards.startWorkers('both');
    closers.push(() => workers.close());
    await waitFor(async () => (await counts()).READY === 120, 20000, 'cards ready');

    const downloads = await Promise.all(
      Array.from({ length: 150 }, () =>
        fetch(`${h.url}/applicants/${first}/admit-card/download`, {
          headers: { authorization: `Bearer ${token}` },
        }),
      ),
    );
    expect(downloads.every((r) => r.status === 200)).toBe(true);
    expect(downloads[0]?.headers.get('content-type')).toBe('application/pdf');
    const body = Buffer.from(await (downloads[0] as Response).arrayBuffer());
    expect(isPdf(body)).toBe(true);
  });

  it('keeps one candidate away from another candidate card and refuses unauthenticated calls', async () => {
    const ids = await seedAllocated(4);
    const [a, b] = ids as [string, string];
    const tokenA = h.tokenFor(a, 'candidate');
    expect((await h.api('GET', `/applicants/${b}/admit-card`, { token: tokenA })).status).toBe(403);
    expect((await h.api('GET', `/applicants/${b}/admit-card/download`, { token: tokenA })).status).toBe(403);
    expect((await h.api('POST', `/applicants/${b}/admit-card/reissue`, { token: tokenA, body: {} })).status).toBe(403);
    expect((await h.api('GET', `/applicants/${a}/admit-card/download`)).status).toBe(401);
    expect((await h.api('POST', '/admin/admit-cards/generate', { token: tokenA })).status).toBe(403);
  });

  it('says there is no seat instead of generating anything for an applicant without one', async () => {
    await h.addCentre('tiny', 'A', [{ shift: 1, seats: 1 }]);
    const a = await h.addApplicant({ prefs: ['A', 'B', 'C'] });
    const b = await h.addApplicant({ prefs: ['A', 'B', 'C'] });
    await h.service.runFull();
    await h.api('POST', '/admin/admit-cards/generate', { token: h.adminToken() });
    const unseated = (await h.service.getSeat(a)).status === 'ALLOCATED' ? b : a;
    const res = await h.api('GET', `/applicants/${unseated}/admit-card/download`, {
      token: h.tokenFor(unseated, 'candidate'),
    });
    expect(res.status).toBe(409);
    const status = await h.api('GET', `/applicants/${unseated}/admit-card`, {
      token: h.tokenFor(unseated, 'candidate'),
    });
    expect(status.json.status).toBe('NO_SEAT');
  });
});

describe('QR verification', () => {
  it('shows only valid or invalid with centre and shift, and rejects old and forged tokens', async () => {
    const ids = await seedAllocated(6);
    const first = ids[0] as string;
    const token = h.tokenFor(first, 'candidate');
    const workers = h.cards.startWorkers('both');
    closers.push(() => workers.close());
    await h.api('POST', '/admin/admit-cards/generate', { token: h.adminToken() });
    await waitFor(async () => (await counts()).READY === 6, 15000, 'cards ready');

    const status = await h.api('GET', `/applicants/${first}/admit-card`, { token });
    expect(status.json.status).toBe('READY');
    const v1Token = status.json.verifyToken as string;
    const check = await h.api('GET', `/verify/${v1Token}`);
    expect(check.status).toBe(200);
    expect(check.json.valid).toBe(true);
    expect(Object.keys(check.json).sort()).toEqual(['centreName', 'district', 'shift', 'valid']);
    expect(JSON.stringify(check.json)).not.toContain('Candidate');

    const tampered = `${v1Token.slice(0, -1)}${v1Token.endsWith('0') ? '1' : '0'}`;
    expect((await h.api('GET', `/verify/${tampered}`)).json).toEqual({ valid: false });
    expect((await h.api('GET', '/verify/garbage')).json).toEqual({ valid: false });

    await h.api('POST', `/applicants/${first}/admit-card/reissue`, { token, body: { reason: 'PHOTO_UPDATE' } });
    await waitFor(async () => {
      const res = await h.pool.query(
        `SELECT 1 FROM admit_cards WHERE applicant_id = $1 AND version = 2 AND status = 'READY'`,
        [first],
      );
      return (res.rowCount ?? 0) === 1;
    }, 15000, 'version 2');
    expect((await h.api('GET', `/verify/${v1Token}`)).json).toEqual({ valid: false });
    const status2 = await h.api('GET', `/applicants/${first}/admit-card`, { token });
    expect(status2.json.version).toBe(2);
    expect((await h.api('GET', `/verify/${status2.json.verifyToken}`)).json.valid).toBe(true);
  });
});

describe('centre cancellation and admit cards', () => {
  it('gives moved candidates new cards, and old cards stop verifying straight away', async () => {
    for (const c of ['c1', 'c2', 'c3']) {
      await h.addCentre(c, 'A', [
        { shift: 1, seats: 6 },
        { shift: 2, seats: 6 },
      ]);
    }
    const ids: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      ids.push(await h.addApplicant({ prefs: ['A', 'B', 'C'] }));
    }
    await h.service.runFull();
    const workers = h.cards.startWorkers('both');
    closers.push(() => workers.close());
    await h.api('POST', '/admin/admit-cards/generate', { token: h.adminToken() });
    await waitFor(async () => (await counts()).READY === 20, 15000, 'initial cards');

    const inC1 = await h.pool.query(
      `SELECT sa.applicant_id FROM seat_assignments sa JOIN slots s ON s.id = sa.slot_id WHERE s.centre_id = 'c1'`,
    );
    const moved = inC1.rows.map((r) => r.applicant_id as string);
    expect(moved.length).toBeGreaterThan(0);
    const oldTokens = new Map<string, string>();
    for (const id of ids) {
      const st = await h.api('GET', `/applicants/${id}/admit-card`, { token: h.tokenFor(id, 'candidate') });
      oldTokens.set(id, st.json.verifyToken);
    }

    const cancel = await h.api('POST', '/admin/centres/c1/cancel', { token: h.adminToken() });
    expect(cancel.status).toBe(200);
    expect(cancel.json.newCardVersions).toBe(moved.length);
    for (const id of moved) {
      expect((await h.api('GET', `/verify/${oldTokens.get(id)}`)).json.valid).toBe(false);
    }
    await waitFor(async () => (await counts()).PENDING === 0, 15000, 'replacement cards');

    for (const id of moved) {
      const st = await h.api('GET', `/applicants/${id}/admit-card`, { token: h.tokenFor(id, 'candidate') });
      expect(st.json.status).toBe('READY');
      expect(st.json.version).toBe(2);
      expect(st.json.centreId).not.toBe('c1');
      expect((await h.api('GET', `/verify/${st.json.verifyToken}`)).json.valid).toBe(true);
    }
    const untouched = ids.filter((id) => !moved.includes(id));
    for (const id of untouched) {
      const st = await h.api('GET', `/applicants/${id}/admit-card`, { token: h.tokenFor(id, 'candidate') });
      expect(st.json.version).toBe(1);
      expect((await h.api('GET', `/verify/${oldTokens.get(id)}`)).json.valid).toBe(true);
    }
    const audit = await h.api('GET', '/admin/audit/admit-cards', { token: h.adminToken() });
    expect(audit.json.ok).toBe(true);
    expect(await h.events('AdmitCardIssued')).toHaveLength(20 + moved.length);
  });

  it('withdraws the card of a candidate who loses the seat and cannot be moved', async () => {
    await h.addCentre('only', 'A', [{ shift: 1, seats: 2 }]);
    const a = await h.addApplicant({ prefs: ['A', 'B', 'C'] });
    await h.addApplicant({ prefs: ['A', 'B', 'C'] });
    await h.service.runFull();
    const workers = h.cards.startWorkers('both');
    closers.push(() => workers.close());
    await h.api('POST', '/admin/admit-cards/generate', { token: h.adminToken() });
    await waitFor(async () => (await counts()).READY === 2, 15000, 'cards');
    const st = await h.api('GET', `/applicants/${a}/admit-card`, { token: h.tokenFor(a, 'candidate') });
    const oldToken = st.json.verifyToken as string;

    const cancel = await h.api('POST', '/admin/centres/only/cancel', { token: h.adminToken() });
    expect(cancel.json.unallocated).toBe(2);
    expect(cancel.json.newCardVersions).toBe(0);
    expect((await h.api('GET', `/verify/${oldToken}`)).json.valid).toBe(false);
    const after = await h.api('GET', `/applicants/${a}/admit-card`, { token: h.tokenFor(a, 'candidate') });
    expect(after.json.status).toBe('NO_SEAT');
    const audit = await h.api('GET', '/admin/audit/admit-cards', { token: h.adminToken() });
    expect(audit.json.ok).toBe(true);
  });
});

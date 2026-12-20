import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { Decimal } from 'decimal.js';
import { signToken } from '../src/common/auth.js';
import { setClockOffset, setClockTo } from '../src/common/clock.js';
import { createRedis } from '../src/common/redis.js';
import { redisUrl } from '../src/common/services.js';
import { sleep } from '../src/common/util.js';
import { encodeSheet, type Mark } from '../src/services/scoring/sheetFormat.js';
import { HubClient } from '../src/simulators/hub.js';

type J = any;

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 1) {
  const arg = process.argv[i] as string;
  if (arg.startsWith('--')) {
    const next = process.argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      args.set(arg.slice(2), next);
      i += 1;
    } else {
      args.set(arg.slice(2), 'true');
    }
  }
}

const SEED = Number(args.get('seed') ?? 1);
const COUNT = Number(args.get('applicants') ?? 240);
const QUESTIONS = Number(args.get('questions') ?? 20);
const ALLOW_DIRTY = args.has('allow-dirty');
const CHAOS = !args.has('no-chaos');
const SECRET = process.env.JWT_SECRET ?? 'dev-only-not-a-real-secret';
const URLS = {
  reg: process.env.REGISTRATION_URL ?? 'http://localhost:3001',
  alloc: process.env.ALLOCATION_URL ?? 'http://localhost:3002',
  score: process.env.SCORING_URL ?? 'http://localhost:3003',
  res: process.env.RESULTS_URL ?? 'http://localhost:3004',
  gw: process.env.GATEWAY_URL ?? 'http://localhost:4001',
  notif: process.env.NOTIFICATIONS_URL ?? 'http://localhost:3005',
  vendor: process.env.VENDOR_URL ?? 'http://localhost:4002',
};

if (!Number.isInteger(COUNT) || COUNT < 30 || COUNT > 5000) {
  throw new Error('--applicants must be a whole number between 30 and 5000');
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rng = mulberry32(SEED);
const chance = (p: number): boolean => rng() < p;
const int = (n: number): number => Math.floor(rng() * n);
function pick<T>(items: readonly T[]): T {
  return items[int(items.length)] as T;
}
function shuffle<T>(items: T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = int(i + 1);
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

const D = Decimal.clone({ precision: 50, rounding: Decimal.ROUND_HALF_UP });
const OPTIONS = ['A', 'B', 'C', 'D'] as const;

interface Call {
  status: number;
  json: J;
}

let repeatedAfterDrop = 0;

const DROPPED = new Set(['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT']);

async function call(base: string, method: string, path: string, token?: string, body?: unknown): Promise<Call> {
  const mayRepeat = !(method === 'POST' && path === '/applicants');
  for (let attempt = 1; ; attempt += 1) {
    try {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: {
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      let json: J = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = text;
      }
      return { status: res.status, json };
    } catch (err) {
      const code = String((err as { cause?: { code?: string } }).cause?.code ?? '');
      if (!mayRepeat || !DROPPED.has(code) || attempt >= 5) {
        throw new Error(`${method} ${base}${path} failed: ${(err as Error).message} ${code}`);
      }
      repeatedAfterDrop += 1;
      await sleep(200 * attempt);
    }
  }
}

const reg = (m: string, p: string, t?: string, b?: unknown) => call(URLS.reg, m, p, t, b);
const alloc = (m: string, p: string, t?: string, b?: unknown) => call(URLS.alloc, m, p, t, b);
const score = (m: string, p: string, t?: string, b?: unknown) => call(URLS.score, m, p, t, b);
const results = (m: string, p: string, t?: string, b?: unknown) => call(URLS.res, m, p, t, b);
const gw = (m: string, p: string, b?: unknown) => call(URLS.gw, m, p, undefined, b);
const notif = (m: string, p: string, t?: string, b?: unknown) => call(URLS.notif, m, p, t, b);
const vendor = (m: string, p: string, b?: unknown) => call(URLS.vendor, m, p, undefined, b);

const adminToken = signToken({ sub: 'runner-admin', role: 'admin' }, SECRET);
const reviewerToken = signToken({ sub: 'runner-reviewer', role: 'reviewer' }, SECRET);

const redis = createRedis(redisUrl());

const checks: { name: string; ok: boolean; detail: string }[] = [];
let phaseNo = 0;

const runStarted = Date.now();

function phase(title: string): void {
  phaseNo += 1;
  console.log(`\n== ${phaseNo}. ${title}  [${Math.round((Date.now() - runStarted) / 1000)} s]`);
}

function say(text: string): void {
  console.log(`   ${text}`);
}

function check(name: string, ok: boolean, detail = ''): boolean {
  checks.push({ name, ok, detail });
  console.log(`   ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  return ok;
}

async function pmap<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = next;
      next += 1;
      if (i >= items.length) {
        return;
      }
      out[i] = await fn(items[i] as T, i);
    }
  });
  await Promise.all(lanes);
  return out;
}

async function waitFor(label: string, fn: () => Promise<boolean>, timeoutMs = 120000, everyMs = 600): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await fn()) {
      return true;
    }
    await sleep(everyMs);
  }
  check(label, false, `gave up after ${Math.round(timeoutMs / 1000)} s`);
  return false;
}

interface Applicant {
  index: number;
  id: string;
  token: string;
  dob: string;
  waiver: boolean;
  needsGroundFloor: boolean;
  needsScribe: boolean;
  prefs: [string, string, string];
  phone?: string;
  phoneKind?: 'ok' | 'none' | 'bad';
  paymentId?: string;
  seat?: J;
  roll?: string;
  shift?: number;
  centreId?: string;
  kind?: 'ok' | 'roll' | 'smudge' | 'corrupt';
  answers?: (string | null)[];
}

const DEFAULT_FAULTS = {
  holdCreateMs: 0,
  callbackCopies: 1,
  lateCallbackCopies: 0,
  dropCallbacks: false,
  queryMode: 'truth',
  holdRefundMs: 0,
  refundMode: 'instant',
};

const chaosLog: string[] = [];

function docker(dockerArgs: string[], timeoutMs = 90000): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => {
    execFile('docker', dockerArgs, { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: `${stdout ?? ''}${stderr ?? ''}`.trim() });
    });
  });
}

async function dockerHas(services: string[]): Promise<boolean> {
  if (!CHAOS) {
    return false;
  }
  for (const service of services) {
    const ps = await docker(['compose', 'ps', '-q', service], 20000);
    if (!ps.ok || ps.out.length === 0) {
      return false;
    }
  }
  return true;
}

function chaosNote(line: string): void {
  chaosLog.push(line);
  say(line);
}

async function killWhile(what: string, service: string, busy: () => Promise<boolean>, downMs = 3000): Promise<number | null> {
  if (!(await dockerHas([service]))) {
    chaosNote(`live kill of ${what}: SKIPPED (the docker CLI or this compose project is not reachable from here, or --no-chaos was given)`);
    return null;
  }
  const until = Date.now() + 30000;
  let working = false;
  while (Date.now() < until) {
    if (await busy()) {
      working = true;
      break;
    }
    await sleep(100);
  }
  if (!working) {
    chaosNote(`live kill of ${what}: NOT DONE, the work finished before the kill could land`);
    return null;
  }
  const killedAt = Date.now();
  const killed = await docker(['compose', 'kill', service], 30000);
  check(`${what} was killed with SIGKILL while it still had work`, killed.ok, killed.ok ? '' : killed.out.slice(0, 160));
  await sleep(downMs);
  const started = await docker(['compose', 'start', service], 60000);
  check(`${what} was started again`, started.ok, started.ok ? '' : started.out.slice(0, 160));
  const downFor = Date.now() - killedAt;
  chaosNote(`live kill of ${what}: DONE, it was down for about ${Math.round(downFor / 100) / 10} s`);
  return downFor;
}

async function killAround(what: string, service: string, during: () => Promise<void>, minDownMs = 4000): Promise<boolean> {
  if (!(await dockerHas([service]))) {
    chaosNote(`live kill of ${what}: SKIPPED (the docker CLI or this compose project is not reachable from here, or --no-chaos was given)`);
    await during();
    return false;
  }
  const killed = await docker(['compose', 'kill', service], 30000);
  check(`${what} was killed with SIGKILL`, killed.ok, killed.ok ? '' : killed.out.slice(0, 160));
  await docker(['compose', 'stop', service], 60000);
  const downAt = Date.now();
  await during();
  const wait = minDownMs - (Date.now() - downAt);
  if (wait > 0) {
    await sleep(wait);
  }
  const started = await docker(['compose', 'start', service], 60000);
  check(`${what} was started again`, started.ok, started.ok ? '' : started.out.slice(0, 160));
  chaosNote(`live kill of ${what}: DONE, it was held down for ${Math.round((Date.now() - downAt) / 100) / 10} s while the work arrived`);
  return true;
}

async function setFaults(faults: Record<string, unknown>): Promise<void> {
  await gw('POST', '/control/faults', { ...DEFAULT_FAULTS, ...faults });
}

async function payAtGateway(paymentId: string, outcome: 'SUCCEEDED' | 'FAILED'): Promise<boolean> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const res = await gw('POST', `/control/pay/${paymentId}`, { outcome });
    if (res.status === 200) {
      return true;
    }
    await sleep(500);
  }
  return false;
}

async function auditOk(label: string, call_: Promise<Call>): Promise<void> {
  const res = await call_;
  check(`${label} audit reports no violations`, res.status === 200 && res.json?.ok === true, res.status === 200 ? '' : `status ${res.status}`);
}

async function preflight(): Promise<void> {
  phase('Preflight');
  for (const [name, url] of Object.entries(URLS)) {
    let up = false;
    try {
      const res = await fetch(`${url}/health`);
      up = res.status === 200;
    } catch {
      up = false;
    }
    if (!check(`${name} answers at ${url}`, up)) {
      console.log('\nStart the system first with: docker compose up -d --build --wait');
      process.exit(2);
    }
  }
  const runs = await alloc('GET', '/admin/allocation/runs', adminToken);
  const keys = await score('GET', '/admin/keys', adminToken);
  const dirty = (Array.isArray(runs.json) && runs.json.length > 0) || (Array.isArray(keys.json) && keys.json.length > 0);
  if (dirty && !ALLOW_DIRTY) {
    console.log('\nThis system already holds an exam run. Start clean with: docker compose down -v && docker compose up -d --build --wait');
    console.log('(or pass --allow-dirty to run on top of existing data, which weakens some checks)');
    process.exit(2);
  }
  await gw('POST', '/control/reset');
  await vendor('POST', '/control/reset');
  await vendor('PUT', '/control/faults/sms', { perSecond: 12, dropEvery: 19, failEvery: 23, loseResponseEvery: 29, receiptCopies: 2, receiptDelayMs: 50 });
  await vendor('PUT', '/control/faults/whatsapp', { perSecond: 20, loseResponseEvery: 37, receiptCopies: 2 });
  await setClockOffset(redis, 0);
  say(`seed ${SEED}, ${COUNT} applicants, ${QUESTIONS} questions`);
}

const applicants: Applicant[] = [];

async function registerAndPay(): Promise<void> {
  phase('Scenario 1: registration and fee payment with timeouts, duplicate, late and lost callbacks');
  const dobs = Array.from({ length: 24 }, (_, i) => `${1997 + (i % 7)}-${String(1 + (i % 12)).padStart(2, '0')}-${String(1 + ((i * 5) % 27)).padStart(2, '0')}`);
  const districts = ['D1', 'D2', 'D3', 'D4', 'D5', 'D6'];
  const draft = Array.from({ length: COUNT }, (_, index) => ({
    index,
    dob: pick(dobs),
    waiver: chance(0.25),
    needsGroundFloor: chance(0.06),
    needsScribe: chance(0.04),
    prefs: shuffle(districts).slice(0, 3) as [string, string, string],
    phoneKind: (index % 17 === 5 ? 'none' : index % 23 === 7 ? 'bad' : 'ok') as 'ok' | 'none' | 'bad',
  }));
  const created = await pmap(draft, 10, async (d) => {
    const res = await reg('POST', '/applicants', undefined, {
      fullName: `Candidate ${d.index + 1}`,
      dateOfBirth: d.dob,
      districtPreferences: d.prefs,
      needsGroundFloor: d.needsGroundFloor,
      needsScribe: d.needsScribe,
      waiverEligible: d.waiver,
      ...(d.phoneKind === 'none' ? {} : { phone: `${d.phoneKind === 'bad' ? '000' : '98'}${String(1000000 + d.index).padStart(7, '0')}` }),
    });
    return { d, res };
  });
  for (const { d, res } of created) {
    if (res.status !== 201) {
      throw new Error(`registration failed: ${res.status} ${JSON.stringify(res.json)}`);
    }
    applicants.push({ ...d, id: res.json.applicantId, token: res.json.token });
  }
  const payers = shuffle(applicants.filter((a) => !a.waiver));
  say(`${applicants.length} registered, ${applicants.length - payers.length} fee waivers, ${payers.length} must pay`);

  const share = (from: number, to: number) => payers.slice(Math.floor(payers.length * from), Math.floor(payers.length * to));
  const batches: { name: string; faults: Record<string, unknown>; members: Applicant[]; presses: number; failFirst?: boolean }[] = [
    { name: 'plain payments', faults: {}, members: share(0, 0.3), presses: 1 },
    { name: 'every callback sent three times, two more arrive late', faults: { callbackCopies: 3, lateCallbackCopies: 2 }, members: share(0.3, 0.5), presses: 1 },
    { name: 'callbacks lost, the sweeper must ask the gateway', faults: { dropCallbacks: true }, members: share(0.5, 0.7), presses: 1 },
    { name: 'gateway slower than our timeout, candidate presses pay three times', faults: { holdCreateMs: 4500 }, members: share(0.7, 0.85), presses: 3 },
    { name: 'first attempt fails at the bank, candidate tries again', faults: {}, members: share(0.85, 1), presses: 1, failFirst: true },
  ];

  for (const batch of batches) {
    if (batch.members.length === 0) {
      continue;
    }
    await setFaults(batch.faults);
    await pmap(batch.members, 8, async (a) => {
      for (let press = 0; press < batch.presses; press += 1) {
        const res = await reg('POST', `/applicants/${a.id}/fee-payment`, a.token);
        if (res.json?.paymentId) {
          a.paymentId = res.json.paymentId;
        }
      }
    });
    await pmap(batch.members, 8, async (a) => {
      let paymentId = a.paymentId;
      if (!paymentId) {
        return;
      }
      if (batch.failFirst) {
        await payAtGateway(paymentId, 'FAILED');
        await waitFor(`first payment of ${a.id} shows as failed`, async () => (await reg('GET', `/applicants/${a.id}/fee-payment`, a.token)).json?.status === 'FAILED', 30000, 300);
        const again = await reg('POST', `/applicants/${a.id}/fee-payment`, a.token);
        paymentId = again.json?.paymentId ?? paymentId;
        a.paymentId = paymentId;
      }
      await payAtGateway(paymentId as string, 'SUCCEEDED');
    });
    await setFaults({});
    say(`${batch.members.length} candidates: ${batch.name}`);
  }
  await gw('POST', '/control/flush-late');

  const settled = await waitFor('every paying applicant becomes COMPLETE', async () => {
    const states = await pmap(payers, 20, async (a) => (await reg('GET', `/applicants/${a.id}`, a.token)).json?.status);
    return states.every((s) => s === 'COMPLETE');
  }, 150000, 1500);
  const statuses = await pmap(payers, 20, async (a) => (await reg('GET', `/applicants/${a.id}/fee-payment`, a.token)).json?.status);
  check('every applicant who paid is COMPLETE', settled);
  check('no payment is left PENDING or DISPUTED', statuses.every((s) => s === 'SUCCEEDED'), `${statuses.filter((s) => s !== 'SUCCEEDED').length} not settled`);

  await gw('POST', '/control/flush-late');
  await sleep(1500);
  const ledger = (await gw('GET', '/control/ledger')).json;
  const charged = Object.entries(ledger.charges as Record<string, number>);
  check('no applicant was charged more than once', charged.every(([, n]) => n <= 1), `${charged.length} charged, ${ledger.total} payments created at the gateway`);
  check('exactly the applicants who owe the fee were charged', charged.length === payers.length && payers.every((a) => ledger.charges[a.id] === 1));
  check('nobody on a fee waiver was charged', applicants.filter((a) => a.waiver).every((a) => ledger.charges[a.id] === undefined));
  await auditOk('fees', reg('GET', '/admin/audit/fees', adminToken));
}

const SHIFTS = [1, 2, 3];
const centres: { id: string; district: string; seats: number; groundFloorSeats: number; scribeSeats: number }[] = [];

async function allocate(): Promise<void> {
  phase('Scenario 2: seat allocation within every limit, and scenario 3: a centre is cancelled');
  const districts = ['D1', 'D2', 'D3', 'D4', 'D5', 'D6'];
  const base = Math.ceil((COUNT * 1.08) / 34.8);
  for (const district of districts) {
    for (const suffix of ['A', 'B']) {
      const tight = district === 'D5' || district === 'D6';
      const seats = tight ? Math.max(1, Math.floor(base * 0.5)) : Math.ceil(base * 1.2);
      const groundFloorSeats = Math.min(seats, Math.ceil(seats * 0.2));
      const scribeSeats = Math.min(seats, Math.ceil(seats * 0.15));
      centres.push({ id: `${district}-${suffix}`, district, seats, groundFloorSeats, scribeSeats });
    }
  }
  for (const c of centres) {
    const res = await alloc('PUT', `/admin/centres/${c.id}`, adminToken, {
      name: `Centre ${c.id}`,
      district: c.district,
      slots: SHIFTS.map((shift) => ({ shift, seats: c.seats, groundFloorSeats: c.groundFloorSeats, scribeSeats: c.scribeSeats })),
    });
    if (res.status !== 200) {
      throw new Error(`could not create centre ${c.id}: ${res.status} ${JSON.stringify(res.json)}`);
    }
  }
  const totalSeats = centres.reduce((n, c) => n + c.seats * SHIFTS.length, 0);
  say(`${centres.length} centres, ${totalSeats} seats for ${applicants.length} applicants`);

  let unknown = [...applicants];
  await waitFor('allocation hears about every completed application', async () => {
    const answers = await pmap(unknown, 20, async (a) => ({ a, status: (await alloc('GET', `/applicants/${a.id}/seat`, adminToken)).status }));
    unknown = answers.filter((x) => x.status === 404).map((x) => x.a);
    return unknown.length === 0;
  }, 120000, 800);

  const runs = await Promise.all([1, 2, 3].map(() => alloc('POST', '/admin/allocation/runs', adminToken)));
  check('three allocation runs started at the same moment all succeed', runs.every((r) => r.status === 201), runs.map((r) => r.status).join(','));
  await pmap(applicants, 20, async (a) => {
    a.seat = (await alloc('GET', `/applicants/${a.id}/seat`, adminToken)).json;
  });
  const allocated = applicants.filter((a) => a.seat?.status === 'ALLOCATED');
  const unallocated = applicants.filter((a) => a.seat?.status === 'UNALLOCATED');
  check('every applicant has a seat or an explicit unallocated flag', allocated.length + unallocated.length === applicants.length, `${allocated.length} seated, ${unallocated.length} unallocated`);
  const perSlot = new Map<string, number>();
  for (const a of allocated) {
    const key = `${a.seat.centreId}/${a.seat.shift}`;
    perSlot.set(key, (perSlot.get(key) ?? 0) + 1);
  }
  const limits = new Map(centres.map((c) => [c.id, c.seats]));
  check('no centre shift is over its seat limit', [...perSlot].every(([key, n]) => n <= (limits.get(key.split('/')[0] as string) as number)));
  say(`${allocated.filter((a) => a.seat.outsidePreference).length} seated outside their three districts, ${allocated.filter((a) => a.seat.prefRank === 1).length} got their first choice`);
  await auditOk('allocation', alloc('GET', '/admin/audit/allocation', adminToken));

  const target = [...perSlot.keys()].map((k) => k.split('/')[0] as string).filter((v, i, all) => all.indexOf(v) === i)[0] as string;
  const inTarget = allocated.filter((a) => a.seat.centreId === target);
  const before = new Map(allocated.map((a) => [a.id, JSON.stringify(a.seat)]));
  const cancelled = await alloc('POST', `/admin/centres/${target}/cancel`, adminToken);
  check(`centre ${target} cancelled`, cancelled.status === 200, `${inTarget.length} candidates were seated there`);
  await pmap(applicants, 20, async (a) => {
    a.seat = (await alloc('GET', `/applicants/${a.id}/seat`, adminToken)).json;
  });
  check('nobody is left at the cancelled centre', applicants.every((a) => a.seat?.centreId !== target));
  check('every other candidate keeps exactly the seat they had', allocated.filter((a) => !inTarget.includes(a)).every((a) => JSON.stringify(a.seat) === before.get(a.id)));
  await auditOk('allocation after the cancellation', alloc('GET', '/admin/audit/allocation', adminToken));
}

async function admitCards(): Promise<void> {
  phase('Scenarios 4, 5 and 6: bulk admit cards, an urgent reissue, and downloads while generating');
  const seated = applicants.filter((a) => a.seat?.status === 'ALLOCATED');
  const genStart = Date.now();
  const gen = await alloc('POST', '/admin/admit-cards/generate', adminToken);
  check('bulk generation accepted', gen.status === 202, `${gen.json?.created} cards in ${gen.json?.chunks} chunks`);
  const batchId = gen.json?.batchId as string;
  const cardOutage = await killWhile('the admit card worker in the middle of the bulk run', 'allocation-cards', async () => {
    const p = (await alloc('GET', `/admin/admit-cards/batches/${batchId}`, adminToken)).json;
    return (p?.READY ?? 0) > 0 && (p?.PENDING ?? 0) > 0;
  });

  const sample = shuffle(seated).slice(0, Math.min(30, seated.length));
  const downloads = await pmap(sample, 10, async (a) => (await alloc('GET', `/applicants/${a.id}/admit-card/download`, a.token)).status);
  check('downloads while cards are being made answer 200 or "still generating", never an error', downloads.every((s) => s === 200 || s === 202), downloads.filter((s) => s === 200).length + ' ready, ' + downloads.filter((s) => s === 202).length + ' generating');

  const urgent: Applicant[] = [];
  await waitFor('two candidates already hold a first card', async () => {
    const order = shuffle(seated);
    for (const a of order) {
      if (urgent.length >= 2) {
        break;
      }
      if (urgent.includes(a)) {
        continue;
      }
      const state = (await alloc('GET', `/applicants/${a.id}/admit-card`, a.token)).json;
      if (state?.status === 'READY') {
        urgent.push(a);
      }
    }
    return urgent.length >= 2;
  }, 120000, 500);
  await pmap(urgent, 2, async (a) => {
    const res = await alloc('POST', `/applicants/${a.id}/admit-card/reissue`, a.token, { reason: 'PHOTO_UPDATE' });
    check(`reissue for ${a.id.slice(0, 8)} accepted and makes one new version`, res.status === 202 && res.json?.newVersions === 1, `status ${res.status}`);
  });
  await waitFor('bulk admit cards finish', async () => {
    const progress = (await alloc('GET', `/admin/admit-cards/batches/${batchId}`, adminToken)).json;
    return progress?.PENDING === 0;
  }, 180000, 800);
  const bulkSeconds = (Date.now() - genStart - (cardOutage ?? 0)) / 1000;
  const made = Number(gen.json?.created ?? 0);
  chaosNote(
    `admit card speed: ${made} cards in ${bulkSeconds.toFixed(1)} s, about ${(made / bulkSeconds).toFixed(1)} cards a second with one card worker${cardOutage ? ' (the time it was down is not counted)' : ''}. Measured by polling, so give or take 1 s`,
  );
  await waitFor('urgent reissues finish', async () => {
    const states = await pmap(urgent, 2, async (a) => (await alloc('GET', `/applicants/${a.id}/admit-card`, a.token)).json);
    return states.every((s) => s?.status === 'READY' && s.version >= 2);
  }, 60000, 500);

  const cards = await pmap(seated, 20, async (a) => (await alloc('GET', `/applicants/${a.id}/admit-card`, a.token)).json);
  seated.forEach((a, i) => {
    const c = cards[i];
    if (c?.status === 'READY') {
      a.roll = c.rollNo;
      a.shift = c.shift;
      a.centreId = c.centreId;
    }
  });
  const withRoll = seated.filter((a) => a.roll);
  check('every seated candidate holds a READY admit card', withRoll.length === seated.length, `${withRoll.length} of ${seated.length}`);
  check('roll numbers are unique', new Set(withRoll.map((a) => a.roll)).size === withRoll.length);
  check('every card shows the seat the candidate was allocated', withRoll.every((a) => a.centreId === a.seat.centreId && a.shift === a.seat.shift));
  check('the reissued cards are version 2 or later', cards.filter((c, i) => urgent.includes(seated[i] as Applicant)).every((c) => c?.version >= 2));
  await accessAndQrChecks(withRoll);
  await auditOk('admit cards', alloc('GET', '/admin/audit/admit-cards', adminToken));
}

async function accessAndQrChecks(seated: Applicant[]): Promise<void> {
  say('candidates cannot reach each other, and an old QR stops working after a reissue');
  const ready = seated.filter((x) => x.roll);
  const a = ready[0];
  const b = ready[1];
  if (!a || !b) {
    check('two seated candidates are available for the access checks', false, `${ready.length} found`);
    return;
  }
  const before = (await alloc('GET', `/applicants/${b.id}/admit-card`, b.token)).json;
  const own = await alloc('GET', `/applicants/${a.id}/admit-card`, a.token);
  check('a candidate can read their own admit card', own.status === 200 && own.json?.status === 'READY');

  const tries: [string, () => Promise<Call>][] = [
    ['seat', () => alloc('GET', `/applicants/${b.id}/seat`, a.token)],
    ['admit card', () => alloc('GET', `/applicants/${b.id}/admit-card`, a.token)],
    ['admit card file', () => alloc('GET', `/applicants/${b.id}/admit-card/download`, a.token)],
    ['admit card reissue', () => alloc('POST', `/applicants/${b.id}/admit-card/reissue`, a.token, { reason: 'PHOTO_UPDATE' })],
    ['application', () => reg('GET', `/applicants/${b.id}`, a.token)],
    ['fee payment', () => reg('GET', `/applicants/${b.id}/fee-payment`, a.token)],
    ['refunds', () => reg('GET', `/applicants/${b.id}/refunds`, a.token)],
  ];
  const answers = await pmap(tries, 4, async ([, run]) => run());
  const leaked = answers.some((r) => JSON.stringify(r.json ?? '').includes(before.rollNo) || JSON.stringify(r.json ?? '').includes(before.verifyToken));
  check(
    'candidate A is refused (403) on every route that holds candidate B data',
    answers.every((r) => r.status === 403),
    tries.map(([label], i) => `${label} ${answers[i]?.status}`).join(', '),
  );
  check('nothing about candidate B is in any of those answers', !leaked);
  const after = (await alloc('GET', `/applicants/${b.id}/admit-card`, b.token)).json;
  check('the refused reissue changed nothing for candidate B', after?.version === before.version && after?.verifyToken === before.verifyToken);
  const anon = await alloc('GET', `/applicants/${b.id}/admit-card`);
  check('a request with no token is refused (401)', anon.status === 401, `status ${anon.status}`);
  const asAdmin = await alloc('GET', '/admin/audit/admit-cards', a.token);
  const asAdminReg = await reg('GET', '/admin/refunds', a.token);
  check('a candidate token cannot reach admin routes', asAdmin.status === 403 && asAdminReg.status === 403, `${asAdmin.status} and ${asAdminReg.status}`);

  const oldToken = before.verifyToken as string;
  const live = await alloc('GET', `/verify/${oldToken}`);
  check('the QR on the current card verifies', live.json?.valid === true && live.json?.shift === before.shift, `valid ${live.json?.valid}`);
  const reissue = await alloc('POST', `/applicants/${b.id}/admit-card/reissue`, b.token, { reason: 'PHOTO_UPDATE' });
  check('candidate B can reissue their own card', reissue.status === 202 && reissue.json?.newVersions === 1, `status ${reissue.status}`);
  let fresh: J = null;
  await waitFor('the reissued card for the QR check is ready', async () => {
    fresh = (await alloc('GET', `/applicants/${b.id}/admit-card`, b.token)).json;
    return fresh?.status === 'READY' && fresh.version > before.version;
  }, 60000, 500);
  const old = await alloc('GET', `/verify/${oldToken}`);
  check('after the reissue the old QR no longer verifies', old.status === 200 && old.json?.valid === false, `valid ${old.json?.valid}`);
  const current = await alloc('GET', `/verify/${fresh?.verifyToken}`);
  check('after the reissue the new QR verifies', current.json?.valid === true);
  const bent = `${fresh?.verifyToken ?? ''}`.slice(0, -1) + (String(fresh?.verifyToken ?? '').endsWith('0') ? '1' : '0');
  const tampered = await alloc('GET', `/verify/${bent}`);
  const junk = await alloc('GET', '/verify/not-a-real-token');
  check('a changed or made up QR token never verifies', tampered.json?.valid === false && junk.json?.valid === false);
}

const keys: Record<number, ({ answer: string; dropped: boolean })[]> = {};
const firstKeys: Record<number, ({ answer: string; dropped: boolean })[]> = {};

function makeKeys(): void {
  for (const shift of SHIFTS) {
    keys[shift] = Array.from({ length: QUESTIONS }, () => ({ answer: pick(OPTIONS), dropped: false }));
  }
}

function sheetAnswers(shift: number): (string | null)[] {
  return Array.from({ length: QUESTIONS }, (_, q) => {
    if (chance(0.12)) {
      return null;
    }
    return chance(0.55) ? (keys[shift] as { answer: string }[])[q]?.answer ?? 'A' : pick(OPTIONS);
  });
}

async function scans(): Promise<void> {
  phase('Scenarios 7, 8 and 16: scan upload from three hubs, unreadable sheets and a corrupt file');
  makeKeys();
  const candidates = applicants.filter((a) => a.roll);
  for (const a of candidates) {
    const roll = rng();
    a.kind = roll < 0.03 ? 'roll' : roll < 0.06 ? 'smudge' : roll < 0.075 ? 'corrupt' : 'ok';
    a.answers = sheetAnswers(a.shift as number);
  }
  const special = candidates.filter((a) => a.kind !== 'ok');
  const normal = candidates.filter((a) => a.kind === 'ok');
  const hub1 = normal.filter((_, i) => i % 3 === 0);
  const hub2 = normal.filter((_, i) => i % 3 === 1);
  const hub3 = [...special, ...normal.filter((_, i) => i % 3 === 2)];

  const bytesFor = (a: Applicant, index: number): Buffer => {
    if (a.kind === 'roll') {
      return encodeSheet({ roll: null, answers: a.answers as Mark[] });
    }
    if (a.kind === 'smudge') {
      const answers = [...(a.answers as Mark[])];
      answers[int(answers.length)] = '?';
      return encodeSheet({ roll: a.roll as string, answers });
    }
    if (a.kind === 'corrupt') {
      return Buffer.from(`not a scanned sheet, hub 3 file ${index}`);
    }
    return encodeSheet({ roll: a.roll as string, answers: a.answers as Mark[] });
  };

  const client = (hub: string) => new HubClient({ baseUrl: URLS.score, hubId: hub, token: signToken({ sub: hub, role: 'hub' }, SECRET) });
  const sheets = (list: Applicant[]) => list.map((a, i) => bytesFor(a, i));
  const s1 = sheets(hub1);
  const s2 = sheets(hub2);
  const s3 = sheets(hub3);

  const first = await client('hub-1').uploadBatch(`hub-1-run-${SEED}`, s1, { dropConnectionAfter: Math.floor(s1.length / 2) });
  check('hub 1 loses its connection part way', first.lostConnection, `${first.sent} of ${first.expected} sheets sent`);
  const resumed = await client('hub-1').uploadBatch(`hub-1-run-${SEED}`, s1);
  check('hub 1 resumes and sends only what was missing', resumed.alreadyThere === first.sent && resumed.sent === s1.length - first.sent, `${resumed.alreadyThere} already there, ${resumed.sent} sent`);

  const second = await client('hub-2').uploadBatch(`hub-2-run-${SEED}`, s2, { flipBitOnFirstTry: (n) => n % 9 === 0 });
  check('hub 2 damaged sheets are refused by checksum and sent again', second.sent === s2.length, `${second.rejectedForChecksum} refused and resent`);

  const third = await client('hub-3').uploadBatch(`hub-3-run-${SEED}`, s3);
  check('hub 3 uploads its batch', third.sent === s3.length);
  const again = await client('hub-3').uploadBatch(`hub-3-run-${SEED}`, s3);
  check('uploading the same batch a second time changes nothing', again.sent === 0 && again.alreadyThere === s3.length);
  const copies = hub3.map((a, i) => ({ a, i })).filter(({ a }) => a.kind === 'ok').slice(0, 8).map(({ i }) => s3[i] as Buffer);
  const resent = await client('hub-3').uploadBatch(`hub-3-resend-${SEED}`, copies);
  check('the same scans sent again under a new batch id are not stored twice', resent.sent + resent.duplicatesAnswered === copies.length);

  const expectedReview = special.filter((a) => a.kind === 'roll' || a.kind === 'smudge');
  const expectedCorrupt = special.filter((a) => a.kind === 'corrupt');
  await waitFor('every sheet is read, in review or quarantined', async () => {
    const summary = (await score('GET', '/admin/scans/summary', adminToken)).json;
    return summary?.RECEIVED === 0;
  }, 180000, 1000);
  let summary = (await score('GET', '/admin/scans/summary', adminToken)).json;
  check('read sheets, review queue and quarantine hold exactly the right sheets', summary.READ === normal.length && summary.REVIEW === expectedReview.length && summary.QUARANTINED === expectedCorrupt.length, `${summary.READ} read, ${summary.REVIEW} in review, ${summary.QUARANTINED} quarantined`);

  const items = (await score('GET', '/admin/review?status=OPEN&limit=1000', reviewerToken)).json as J[];
  check('every unreadable sheet has one open review item', items.length === expectedReview.length);
  for (const item of items) {
    const owner = hub3[item.sheetNo - 1] as Applicant;
    const res = await score('POST', `/admin/review/${item.id}/resolve`, reviewerToken, { rollNo: owner.roll, answers: owner.answers });
    if (res.status !== 200) {
      check(`review item ${item.id} resolved`, false, `status ${res.status} ${JSON.stringify(res.json)}`);
    }
  }
  await waitFor('resolved sheets are read', async () => {
    summary = (await score('GET', '/admin/scans/summary', adminToken)).json;
    return summary.REVIEW === 0 && summary.RECEIVED === 0;
  }, 60000, 800);
  check('after review every sheet except the corrupt files is read', summary.READ === normal.length + expectedReview.length && summary.QUARANTINED === expectedCorrupt.length);
  const rejects = await pmap(expectedCorrupt, 4, async (a) => {
    const at = hub3.indexOf(a);
    const found = await client('hub-3').putSheet(`hub-3-run-${SEED}`, at + 1, s3[at] as Buffer);
    const sheetId = found.json?.sheetId as string | undefined;
    if (!sheetId) {
      return 0;
    }
    return (await score('POST', `/admin/sheets/${sheetId}/reject`, reviewerToken, { reason: 'file is not a scanned answer sheet' })).status;
  });
  check('each corrupt file is rejected by a reviewer so it stops blocking publication', rejects.every((status) => status === 200), `${rejects.length} corrupt files`);
  summary = (await score('GET', '/admin/scans/summary', adminToken)).json;
  check('nothing is left in quarantine', summary.QUARANTINED === 0 && summary.REJECTED === expectedCorrupt.length, `${summary.REJECTED} rejected`);
  await auditOk('scans', score('GET', '/admin/audit/scans', adminToken));
}

function applyKey(answers: (string | null)[], key: { answer: string; dropped: boolean }[]): { quarters: number; wrong: number } {
  let quarters = 0;
  let wrong = 0;
  answers.forEach((given, i) => {
    const k = key[i] as { answer: string; dropped: boolean };
    if (k.dropped) {
      quarters += 4;
    } else if (given === null) {
      quarters += 0;
    } else if (given === k.answer) {
      quarters += 4;
    } else {
      quarters -= 1;
      wrong += 1;
    }
  });
  return { quarters, wrong };
}

interface Expected {
  a: Applicant;
  quarters: number;
  wrong: number;
  norm: string;
  rank: number;
}

function expectedResults(): Expected[] {
  const included = applicants.filter((a) => a.roll && a.kind !== 'corrupt');
  const rows = included.map((a) => ({ a, ...applyKey(a.answers as (string | null)[], keys[a.shift as number] as { answer: string; dropped: boolean }[]) }));
  const stats = (values: Decimal[]) => {
    const n = new D(values.length);
    const mean = values.reduce((x, y) => x.plus(y), new D(0)).div(n);
    const variance = values.reduce((x, y) => x.plus(y.minus(mean).pow(2)), new D(0)).div(n);
    return { mean, sd: variance.sqrt() };
  };
  const overall = stats(rows.map((r) => new D(r.quarters).div(4)));
  const perShift = new Map<number, { mean: Decimal; sd: Decimal }>();
  for (const shift of SHIFTS) {
    const inShift = rows.filter((r) => r.a.shift === shift);
    if (inShift.length > 0) {
      perShift.set(shift, stats(inShift.map((r) => new D(r.quarters).div(4))));
    }
  }
  const withNorm = rows.map((r) => {
    const s = perShift.get(r.a.shift as number) as { mean: Decimal; sd: Decimal };
    const raw = new D(r.quarters).div(4);
    const value = s.sd.isZero() ? overall.mean : overall.mean.plus(overall.sd.mul(raw.minus(s.mean)).div(s.sd));
    return { ...r, norm: value.toDecimalPlaces(2, D.ROUND_HALF_UP).toFixed(2) };
  });
  return withNorm.map((r) => {
    const better = withNorm.filter((o) => {
      const on = Number(o.norm);
      const rn = Number(r.norm);
      return on > rn || (on === rn && o.wrong < r.wrong) || (on === rn && o.wrong === r.wrong && o.a.dob < r.a.dob);
    }).length;
    return { ...r, rank: better + 1 };
  });
}

function marksOf(quarters: number): string {
  const sign = quarters < 0 ? '-' : '';
  const abs = Math.abs(quarters);
  return `${sign}${Math.floor(abs / 4)}.${['00', '25', '50', '75'][abs % 4]}`;
}

async function marking(): Promise<void> {
  phase('Scenario 10: the first answer key, then a revised key that rescores only what it changes');
  const initial = await score('POST', '/admin/keys/initial', adminToken, {
    reason: 'official key from the exam board',
    shifts: SHIFTS.map((shift) => ({ shift, answers: (keys[shift] as { answer: string }[]).map((k) => k.answer) })),
  });
  check('initial key accepted', initial.status === 201, JSON.stringify(initial.json?.version ?? initial.json));
  let polls = 0;
  const scoredFirst = await waitFor('every sheet is scored against the first key', async () => {
    const audit = (await score('GET', '/admin/audit/scoring', adminToken)).json;
    polls += 1;
    if (polls % 10 === 0) {
      say(`waiting: ${audit?.pendingScoring} sheets not scored yet, ${audit?.openRuns} runs open, ${audit?.failedRuns} failed`);
    }
    return audit?.pendingScoring === 0 && audit?.openRuns === 0;
  }, 150000, 1000);
  if (!scoredFirst) {
    say(`scoring audit at the time: ${JSON.stringify((await score('GET', '/admin/audit/scoring', adminToken)).json)}`);
  }

  for (const shift of SHIFTS) {
    firstKeys[shift] = (keys[shift] as { answer: string; dropped: boolean }[]).map((k) => ({ ...k }));
  }
  const changes: J[] = [];
  const touch = (shift: number, question: number, dropped: boolean) => {
    const current = (keys[shift] as { answer: string; dropped: boolean }[])[question - 1] as { answer: string; dropped: boolean };
    if (dropped) {
      current.dropped = true;
      changes.push({ shift, question, dropped: true });
    } else {
      const next = OPTIONS[(OPTIONS.indexOf(current.answer as 'A') + 1) % 4] as string;
      current.answer = next;
      changes.push({ shift, question, answer: next });
    }
  };
  touch(2, 3, false);
  touch(2, 7, false);
  touch(3, 10, true);
  let revision: Call = { status: 0, json: null };
  await killAround('the score worker just before the revised key arrives', 'scoring-score', async () => {
    revision = await score('POST', '/admin/keys/revisions', adminToken, { reason: 'two answers corrected and one question dropped', changes });
  });
  check('revised key accepted', revision.status === 201, `shifts changed: 2 and 3, version ${revision.json?.version}`);
  await waitFor('the revision finishes and normalisation is current', async () => {
    const audit = (await score('GET', '/admin/audit/scoring', adminToken)).json;
    const runs = (await score('GET', '/admin/revisions', adminToken)).json as J[];
    return audit?.pendingScoring === 0 && audit?.openRuns === 0 && audit?.latestNormalisationCurrent === true && runs.every((r) => r.status === 'DONE');
  }, 150000, 1000);
  const audit = (await score('GET', '/admin/audit/scoring', adminToken)).json;
  check('no sheet is scored against an older key than the newest', audit.scoresAgainstOlderKeyThanNewest === 0);
  await auditOk('scoring', score('GET', '/admin/audit/scoring', adminToken));
}

let published: Expected[] = [];

async function publish(): Promise<void> {
  phase('Scenario 12: results go live at the published minute, with independently computed marks and ranks');
  const expected = expectedResults();
  const included = new Map(expected.map((e) => [e.a.id, e]));
  await waitFor('results are ready to be staged', async () => (await results('GET', '/admin/results/readiness', adminToken)).json?.canStage === true, 120000, 1000);

  const sample = shuffle(expected).slice(0, Math.min(10, expected.length));
  const lookup = (e: { a: Applicant }, dob = e.a.dob) => results('GET', `/results/lookup?rollNo=${e.a.roll}&dob=${dob}`);
  const before = await Promise.all(sample.map((e) => lookup(e)));
  check('nothing is published before a revision is staged', before.every((r) => r.status === 404));

  await setClockOffset(redis, 0);
  await sleep(900);
  const publishAt = new Date(Date.now() + 120000);
  const staged = await results('POST', '/admin/results/revisions', adminToken, { publishAt: publishAt.toISOString(), reason: 'first publication' });
  check('results staged for a minute two minutes from now', staged.status === 201, JSON.stringify(staged.json));

  await setClockTo(redis, new Date(publishAt.getTime() - 2000));
  await sleep(1200);
  const early = await Promise.all(sample.map((e) => lookup(e)));
  check('two seconds before the minute nobody can see a result', early.every((r) => r.status === 404));

  await setClockTo(redis, new Date(publishAt.getTime() + 1000));
  await sleep(1200);
  const served = await pmap(expected, 20, async (e) => ({ e, res: await lookup(e) }));
  check('at the minute every candidate with a sheet gets a result', served.every(({ res }) => res.status === 200), `${served.filter(({ res }) => res.status === 200).length} of ${served.length}`);
  const wrongRaw = served.filter(({ e, res }) => res.json?.rawMarks !== marksOf(e.quarters)).length;
  const wrongNorm = served.filter(({ e, res }) => res.json?.normalisedMarks !== e.norm).length;
  const wrongRank = served.filter(({ e, res }) => res.json?.rank !== e.rank).length;
  check('raw marks match an independent recount of every sheet', wrongRaw === 0, `${wrongRaw} differ`);
  check('normalised marks match an independent calculation', wrongNorm === 0, `${wrongNorm} differ`);
  check('ranks match an independent ranking, ties included', wrongRank === 0, `${wrongRank} differ`);
  check('every answer says how many candidates were ranked', served.every(({ res }) => res.json?.outOf === expected.length));
  const toQuarters = (marks: string): number => Math.round(Number(marks) * 4);
  const wrongWhy = served.filter(({ e, res }) => {
    const list = (res.json?.changes ?? []) as J[];
    const first = applyKey(e.a.answers as (string | null)[], firstKeys[e.a.shift as number] as { answer: string; dropped: boolean }[]).quarters;
    const moved = list.reduce((sum, c) => sum + toQuarters(c.after) - toQuarters(c.before), 0);
    return first + moved !== e.quarters;
  }).length;
  check('the questions that moved explain the whole difference between the first key and the final marks', wrongWhy === 0, `${wrongWhy} candidates do not add up`);
  const changedNow = served.filter(({ res }) => (res.json?.changes ?? []).length > 0);
  check('some candidates were told which questions moved, and none in a shift the revised key did not touch', changedNow.length > 0 && changedNow.every(({ e }) => e.a.shift === 2 || e.a.shift === 3), `${changedNow.length} candidates have changes`);
  check('the first publication says so and has nothing before it', served.every(({ res }) => res.json?.reason === 'first publication' && res.json?.previous === null));

  const scoringServices = ['scoring', 'scoring-worker', 'scoring-scan', 'scoring-score'];
  if (await dockerHas(scoringServices)) {
    const stopped = await docker(['compose', 'stop', ...scoringServices], 90000);
    check('all four scoring services were stopped', stopped.ok, stopped.ok ? '' : stopped.out.slice(0, 160));
    const during = await pmap(shuffle(served).slice(0, Math.min(40, served.length)), 10, async ({ e, res }) => ({ then: res.json, now: await lookup(e) }));
    check(
      'with every scoring service stopped, result lookups still answer exactly as before',
      during.every((d) => d.now.status === 200 && JSON.stringify(d.now.json) === JSON.stringify(d.then)),
      `${during.length} lookups`,
    );
    const back = await docker(['compose', 'start', ...scoringServices], 90000);
    check('the scoring services were started again', back.ok, back.ok ? '' : back.out.slice(0, 160));
    await waitFor('the scoring service answers again', async () => {
      try {
        return (await fetch(`${URLS.score}/health`)).status === 200;
      } catch {
        return false;
      }
    }, 90000, 1000);
    chaosNote('live stop of all scoring services while results are being looked up: DONE');
  } else {
    chaosNote('live stop of all scoring services while results are being looked up: SKIPPED (the docker CLI or this compose project is not reachable from here, or --no-chaos was given)');
  }
  const wrongDob = await Promise.all(sample.map((e) => lookup(e, '1980-01-01')));
  check('a wrong date of birth never returns a result', wrongDob.every((r) => r.status === 404));
  const noSheet = applicants.filter((a) => a.roll && !included.has(a.id));
  const missing = await Promise.all(noSheet.map((a) => lookup({ a })));
  check('a candidate whose sheet could not be read gets no result', missing.every((r) => r.status === 404), `${noSheet.length} such candidates`);
  await auditOk('results', results('GET', '/admin/audit/results', adminToken));
  published = expected;
}

async function objectionsAndRefunds(): Promise<void> {
  phase('Scenario 9: objections, fees, one ruling each, and a refund exactly once');
  const pool = shuffle(published).slice(0, Math.max(6, Math.floor(published.length * 0.15)));
  const raised: { e: Expected; id: string; questionNo: number; paymentId?: string }[] = [];
  await pmap(pool, 8, async (e) => {
    const questionNo = 1 + int(QUESTIONS);
    const res = await score('POST', '/objections', e.a.token, { questionNo, reason: 'my answer matches the printed solution' });
    if (res.status === 201) {
      raised.push({ e, id: res.json.id, questionNo });
    }
  });
  check('every objection was recorded', raised.length === pool.length, `${raised.length} raised`);
  const other = raised[1];
  if (other) {
    const mineOnly = await score('GET', '/objections/mine', (raised[0] as (typeof raised)[number]).e.a.token);
    check(
      'a candidate sees only their own objections',
      mineOnly.status === 200 && Array.isArray(mineOnly.json) && mineOnly.json.length === 1 && mineOnly.json[0]?.id === (raised[0] as (typeof raised)[number]).id,
      `${mineOnly.json?.length} listed`,
    );
  }
  const first = raised[0] as (typeof raised)[number];
  const twice = await score('POST', '/objections', first.e.a.token, { questionNo: first.questionNo, reason: 'my answer matches the printed solution' });
  check('raising the same objection again returns the existing one', twice.status === 200 && twice.json?.id === first.id, `status ${twice.status}`);

  const half = Math.floor(raised.length / 2);
  const groups = [
    { members: raised.slice(0, half), faults: { callbackCopies: 2, lateCallbackCopies: 1 } },
    { members: raised.slice(half), faults: { dropCallbacks: true } },
  ];
  for (const group of groups) {
    await setFaults(group.faults);
    await pmap(group.members, 8, async (o) => {
      const started = await waitFor(`fee payment for objection ${o.id.slice(0, 8)} can start`, async () => {
        const res = await reg('POST', `/objections/${o.id}/fee-payment`, o.e.a.token);
        if ((res.status === 200 || res.status === 202) && res.json?.paymentId) {
          o.paymentId = res.json.paymentId;
          return true;
        }
        return false;
      }, 30000, 400);
      if (started) {
        await payAtGateway(o.paymentId as string, 'SUCCEEDED');
      }
    });
    await setFaults({});
  }
  await gw('POST', '/control/flush-late');
  await waitFor('every objection fee is paid', async () => {
    const waiting = (await score('GET', '/admin/objections?status=AWAITING_FEE&limit=1000', reviewerToken)).json as J[];
    return waiting.length === 0;
  }, 150000, 1500);
  const paid = (await score('GET', '/admin/objections?status=PAID&limit=1000', reviewerToken)).json as J[];
  check('all fees arrived exactly once and every objection is waiting for a ruling', paid.length === raised.length);
  if (raised.length >= 2) {
    const [x, y] = raised as [(typeof raised)[number], (typeof raised)[number]];
    const mine = await reg('GET', `/objections/${x.id}/fee-payment`, x.e.a.token);
    const theirs = await reg('GET', `/objections/${x.id}/fee-payment`, y.e.a.token);
    check('only the candidate who raised an objection can read its fee payment', mine.status === 200 && theirs.status === 404 && !JSON.stringify(theirs.json ?? '').includes(String(x.paymentId)), `own ${mine.status}, other ${theirs.status}`);
  }

  await setFaults({ holdRefundMs: 4500 });
  const decisions = shuffle(raised).map((o, i) => ({ o, uphold: i % 2 === 0 }));
  await pmap(decisions, 8, async ({ o, uphold }) => {
    const body = { decision: uphold ? 'UPHOLD' : 'REJECT', note: 'checked against the printed solution' };
    const pair = await Promise.all([score('POST', `/admin/objections/${o.id}/ruling`, reviewerToken, body), score('POST', `/admin/objections/${o.id}/ruling`, reviewerToken, body)]);
    const created = pair.filter((r) => r.status === 201).length;
    const replayed = pair.filter((r) => r.status === 200).length;
    if (created !== 1 || replayed !== 1) {
      check(`ruling on ${o.id} is recorded once when sent twice at the same time`, false, pair.map((r) => r.status).join(','));
    }
    const opposite = await score('POST', `/admin/objections/${o.id}/ruling`, reviewerToken, { decision: uphold ? 'REJECT' : 'UPHOLD', note: 'changed my mind' });
    if (opposite.status !== 409) {
      check(`the opposite ruling on ${o.id} is refused`, false, `status ${opposite.status}`);
    }
  });
  say('rulings sent twice at once, then the opposite ruling tried on each');
  await sleep(7000);
  await setFaults({});

  const upheld = decisions.filter((d) => d.uphold);
  const rejected = decisions.filter((d) => !d.uphold);
  await waitFor('every upheld objection is refunded', async () => {
    const done = (await reg('GET', '/admin/refunds?status=SUCCEEDED&limit=1000', adminToken)).json as J[];
    return done.length >= upheld.length;
  }, 150000, 1500);
  const refunds = (await reg('GET', '/admin/refunds?limit=1000', adminToken)).json as J[];
  check('one refund per upheld objection and none for the others', refunds.length === upheld.length && refunds.every((r) => r.status === 'SUCCEEDED'), `${refunds.length} refunds for ${upheld.length} upheld`);
  const ledger = (await gw('GET', '/control/ledger')).json;
  check('the gateway refunded each upheld fee exactly once', upheld.every(({ o }) => ledger.refunds[o.paymentId as string] === 1));
  check('the gateway refunded the full fee each time', upheld.every(({ o }) => ledger.refundedPaise[o.paymentId as string] === 10000));
  check('the gateway refunded nothing for rejected objections', rejected.every(({ o }) => ledger.refunds[o.paymentId as string] === undefined));
  await auditOk('refunds', reg('GET', '/admin/audit/refunds', adminToken));
  await auditOk('objections', score('GET', '/admin/audit/objections', adminToken));
}

async function laterChecks(): Promise<void> {
  phase('Scenarios 17 and 18 and the lookup lock: a newer event version, a rebuilt merit list, wrong guesses');
  const parkedLen = async (group: string): Promise<number> => redis.xlen(`parked.${group}`).catch(() => 0);
  const before = { allocation: await parkedLen('allocation'), results: await parkedLen('results') };
  const eventId = randomUUID();
  const envelope = {
    eventId,
    type: 'ApplicationCompleted',
    version: 2,
    occurredAt: new Date().toISOString(),
    traceId: randomUUID(),
    producer: 'registration',
    aggregateId: eventId,
    payload: { applicantId: eventId, shapeFromTheFuture: true },
  };
  await redis.xadd('ev.registration', '*', 'data', JSON.stringify(envelope));
  await waitFor('a version 2 event is parked by allocation and by results', async () => (await parkedLen('allocation')) === before.allocation + 1 && (await parkedLen('results')) === before.results + 1, 30000, 500);
  const stuck = await redis.xpending('ev.registration', 'allocation').catch(() => null);
  check('the parked event is not left pending in the source stream', !stuck || Number((stuck as unknown[])[0]) === 0);
  for (const group of ['allocation', 'results']) {
    const entries = (await redis.xrange(`parked.${group}`, '-', '+')) as [string, string[]][];
    for (const [id, fields] of entries) {
      if (fields.includes(eventId) || fields.some((f) => f.includes(eventId))) {
        await redis.xdel(`parked.${group}`, id);
      }
    }
  }
  check('the parked test event was cleared again', (await parkedLen('allocation')) === before.allocation && (await parkedLen('results')) === before.results);
  const health = await Promise.all([
    call(URLS.reg, 'GET', '/health'),
    call(URLS.alloc, 'GET', '/health'),
    call(URLS.score, 'GET', '/health'),
    call(URLS.res, 'GET', '/health'),
  ]);
  check('all four services still answer after the parked event', health.every((h) => h.status === 200));

  const rebuilt = await results('GET', '/admin/results/revisions/1/rebuild', adminToken);
  check('the published merit list equals a rebuild from the staged scores', rebuilt.status === 200 && rebuilt.json?.identical === true && rebuilt.json?.storedCandidates === published.length, rebuilt.status === 200 ? `${rebuilt.json?.storedCandidates} ranked, ${rebuilt.json?.differenceCount} differences, ${rebuilt.json?.tookMs} ms` : `status ${rebuilt.status}`);

  const lockRoll = `PH269${String(Date.now() % 1000000).padStart(6, '0')}`;
  const guesses: number[] = [];
  for (let i = 0; i < 12; i += 1) {
    const day = String(1 + i).padStart(2, '0');
    guesses.push((await results('GET', `/results/lookup?rollNo=${lockRoll}&dob=1990-02-${day}`)).status);
  }
  check('after ten wrong tries one roll number is locked for a while', guesses.slice(0, 10).every((s) => s === 404) && guesses.slice(10).every((s) => s === 429), guesses.join(','));
  const sample = published[0];
  if (sample) {
    const fine = await results('GET', `/results/lookup?rollNo=${sample.a.roll}&dob=${sample.a.dob}`);
    check('other roll numbers are not affected by the lock', fine.status === 200);
  }
}

async function notificationChecks(): Promise<void> {
  phase('Scenario 13: sms then whatsapp through a vendor that limits, drops and fails');
  const settled = await waitFor('every notification reaches an end state', async () => (await notif('GET', '/admin/notifications/summary', adminToken)).json?.openNotifications === 0, 150000, 1500);
  const ledger = (await vendor('GET', '/control/ledger')).json;
  check('the vendor rate limit was hit and handled', ledger.sms.rateLimited > 0, `${ledger.sms.rateLimited} sms and ${ledger.whatsapp.rateLimited} whatsapp requests were answered 429`);
  check('some responses were lost on the way back and some messages were dropped', ledger.sms.lostResponses > 0 && ledger.sms.dropped > 0, `${ledger.sms.lostResponses} lost answers, ${ledger.sms.dropped} dropped, ${ledger.sms.failed} failed`);
  check('no message was ever sent twice on the same channel', ledger.sms.maxSendsPerRef <= 1 && ledger.whatsapp.maxSendsPerRef <= 1, `${ledger.sms.distinctRefs} sms and ${ledger.whatsapp.distinctRefs} whatsapp messages`);
  say(`${ledger.whatsapp.distinctRefs} messages went out on whatsapp after an sms failed or got no receipt`);

  const sample = applicants.filter((a) => a.roll).slice(0, 300);
  const seen = await pmap(sample, 15, async (a) => {
    const res = await notif('GET', `/admin/notifications/applicants/${a.id}`, adminToken);
    const groups = new Map<string, J[]>();
    for (const n of (res.json?.notifications ?? []) as J[]) {
      const key = `${n.kind}:${n.ref}`;
      groups.set(key, [...(groups.get(key) ?? []), n]);
    }
    return { a, groups };
  });
  const bad = (pred: (a: Applicant, rows: J[]) => boolean, kind: string) =>
    seen.filter(({ a, groups }) => a.phoneKind === kind && [...groups.values()].some((rows) => !pred(a, rows))).length;
  const withPhone = seen.filter(({ a }) => a.phoneKind === 'ok');
  const wrongOk = bad((_a, rows) => rows.some((r) => r.status === 'DELIVERED'), 'ok');
  check('everyone with a working number got every notice on one of the two channels', wrongOk === 0, `${withPhone.length} candidates checked, ${wrongOk} missed something`);
  const noMissingKinds = seen.every(({ groups }) => [...groups.keys()].some((k) => k.startsWith('ADMIT_CARD:')) && [...groups.keys()].some((k) => k.startsWith('RESULT:')));
  check('every candidate with a roll number was told about the admit card and the result', noMissingKinds);
  const badNumbers = seen.filter(({ a }) => a.phoneKind === 'bad');
  const wrongBad = bad((_a, rows) => !rows.some((r) => r.status === 'DELIVERED') && rows.some((r) => r.channel === 'WHATSAPP' && r.status === 'FAILED'), 'bad');
  check('a number the vendor rejects is tried on sms, then whatsapp, and then given up on', wrongBad === 0, `${badNumbers.length} such candidates`);
  const noPhone = seen.filter(({ a }) => a.phoneKind === 'none');
  const wrongNone = bad((_a, rows) => rows.every((r) => r.status === 'SKIPPED'), 'none');
  check('nobody without a phone number is sent anything', wrongNone === 0, `${noPhone.length} such candidates`);
  const hasEvents = (await redis.xlen('ev.notifications').catch(() => 0)) > 0;
  check('the notification service publishes its own events', hasEvents);
  check('the notification run ended with nothing left open', settled);
  await auditOk('notifications', notif('GET', '/admin/audit/notifications', adminToken));
}

async function departmentChecks(): Promise<void> {
  phase('Scenario 14: a corrected revision is pushed to every department, in order, once');
  const base = process.env.DEPARTMENT_WEBHOOK_BASE ?? (URLS.vendor.includes('localhost') ? 'http://sims:4002' : URLS.vendor);
  const ids = ['dept-a', 'dept-b', 'dept-c'];
  await vendor('PUT', '/control/departments/dept-b', { mode: 'lose_first' });
  await vendor('PUT', '/control/departments/dept-c', { mode: 'down' });
  for (const id of ids) {
    const res = await notif('PUT', `/admin/departments/${id}`, adminToken, { name: `Department ${id}`, webhookUrl: `${base}/departments/${id}/revisions` });
    if (res.status !== 200) {
      throw new Error(`could not register ${id}: ${res.status} ${JSON.stringify(res.json)}`);
    }
  }
  const deliveries = async (revision?: number): Promise<J[]> => ((await notif('GET', `/admin/departments/deliveries${revision ? `?revision=${revision}` : ''}`, adminToken)).json?.deliveries ?? []) as J[];
  const statusOf = (rows: J[], id: string, revision: number): string | undefined => rows.find((r) => r.departmentId === id && r.revision === revision)?.status;
  await waitFor('departments a and b receive revision 1 and department c is still being retried', async () => {
    const rows = await deliveries(1);
    return statusOf(rows, 'dept-a', 1) === 'DELIVERED' && statusOf(rows, 'dept-b', 1) === 'DELIVERED' && (rows.find((r) => r.departmentId === 'dept-c')?.attempts ?? 0) >= 2;
  }, 60000, 500);

  const offset = Number((await redis.get('clock:offset_ms')) ?? '0');
  const now = new Date(Date.now() + offset);
  const publishAt = new Date(now.getTime() + 120000);
  const staged = await results('POST', '/admin/results/revisions', adminToken, { publishAt: publishAt.toISOString(), reason: 'corrected revision after the key challenge', rebuildOf: 1 });
  check('a corrected revision is staged as a rebuild of revision 1', staged.status === 201, `status ${staged.status} ${staged.status === 201 ? '' : JSON.stringify(staged.json)}`);
  await setClockTo(redis, new Date(publishAt.getTime() + 1000));
  await waitFor('revision 2 reaches departments a and b', async () => {
    const rows = await deliveries(2);
    return statusOf(rows, 'dept-a', 2) === 'DELIVERED' && statusOf(rows, 'dept-b', 2) === 'DELIVERED';
  }, 60000, 500);
  const again = shuffle(published).slice(0, Math.min(10, published.length));
  const second = await pmap(again, 5, async (e) => ({ e, res: await results('GET', `/results/lookup?rollNo=${e.a.roll}&dob=${e.a.dob}`) }));
  check(
    'after the corrected revision a candidate sees the reason and the marks it replaced',
    second.every(
      ({ e, res }) =>
        res.status === 200 &&
        res.json?.revision === 2 &&
        res.json?.reason === 'corrected revision after the key challenge' &&
        res.json?.previous?.revision === 1 &&
        res.json?.previous?.rawMarks === marksOf(e.quarters) &&
        res.json?.previous?.normalisedMarks === e.norm &&
        res.json?.previous?.rank === e.rank,
    ),
    `${second.filter(({ res }) => res.json?.revision === 2).length} of ${second.length} on revision 2`,
  );
  const all = await deliveries();
  check('the old revision is dropped for the department that was down', statusOf(all, 'dept-c', 1) === 'SUPERSEDED', `revision 1 is ${statusOf(all, 'dept-c', 1)}`);
  check('the corrected revision waits for that department', ['PENDING', 'SENDING'].includes(statusOf(all, 'dept-c', 2) ?? ''), `revision 2 is ${statusOf(all, 'dept-c', 2)}`);

  await vendor('PUT', '/control/departments/dept-c', { mode: 'ok' });
  await waitFor('department c receives the corrected revision once it is back', async () => statusOf(await deliveries(2), 'dept-c', 2) === 'DELIVERED', 60000, 500);
  const ledger = (await vendor('GET', '/control/ledger')).json.departments as Record<string, J>;
  const order = (id: string): number[] => (ledger[id]?.accepted ?? []).map((r: J) => r.revision);
  check('departments a and b got revision 1 and then revision 2', JSON.stringify(order('dept-a')) === '[1,2]' && JSON.stringify(order('dept-b')) === '[1,2]', `${order('dept-a')} / ${order('dept-b')}`);
  check('department c only ever got the corrected revision', JSON.stringify(order('dept-c')) === '[2]', `${order('dept-c')}`);
  check('a lost answer was retried and the department still counted it once', (ledger['dept-b']?.lostResponses ?? 0) >= 1 && (ledger['dept-b']?.duplicates ?? 0) >= 1 && order('dept-b').length === 2, `${ledger['dept-b']?.lostResponses} lost, ${ledger['dept-b']?.duplicates} repeats`);
  check('no department ever received an older revision after a newer one', ids.every((id) => order(id).every((r, i, list) => i === 0 || (list[i - 1] as number) < r)));
  check('every department request was signed', ids.every((id) => (ledger[id]?.badSignature ?? 0) === 0));
  await auditOk('notifications and department pushes', notif('GET', '/admin/audit/notifications', adminToken));
}

let absentTarget: Applicant | undefined;

async function lateAttendance(): Promise<void> {
  phase('Scenario 15: attendance scanned offline arrives hours late and twice');
  const everyone = applicants.filter((a) => a.roll && a.seat?.centreId);
  absentTarget = [...everyone].reverse().find((a) => a.kind !== 'corrupt' && a.answers);
  const seated = everyone.filter((a) => a !== absentTarget).slice(0, 41);
  const hubToken = signToken({ sub: 'hub-late', role: 'hub' }, SECRET);
  const scannedAt = new Date(Date.now() - 3.5 * 3600 * 1000).toISOString();
  const good = seated.slice(0, 40).map((a, i) => ({ recordId: `att-${SEED}-${i}`, rollNo: a.roll as string, centreId: a.seat.centreId as string, scannedAt }));
  const stray = seated[40];
  const otherCentre = centres.find((c) => c.id !== stray?.seat?.centreId)?.id ?? 'D1-A';
  const records = [
    ...good,
    ...(stray ? [{ recordId: `att-${SEED}-wrong`, rollNo: stray.roll as string, centreId: otherCentre, scannedAt }] : []),
    { recordId: `att-${SEED}-unknown`, rollNo: `PH269${String(Date.now() % 1000000).padStart(6, '0')}`, centreId: 'D1-A', scannedAt },
  ];
  const before = await Promise.all(seated.slice(0, 10).map(async (a) => JSON.stringify((await alloc('GET', `/applicants/${a.id}/seat`, adminToken)).json)));
  const first = await alloc('POST', '/hubs/hub-late/attendance', hubToken, { batchId: `late-${SEED}`, records });
  check('a batch scanned hours ago is accepted and every record keeps its scan time', first.status === 200 && first.json?.recorded === records.length && first.json?.late === records.length, JSON.stringify(first.json).slice(0, 200));
  check('a record for the wrong centre and one for an unknown roll are stored and flagged', first.json?.flagged === (stray ? 2 : 1), `${first.json?.flagged} flagged`);
  const again = await alloc('POST', '/hubs/hub-late/attendance', hubToken, { batchId: `late-${SEED}`, records });
  check('the same batch sent again adds nothing', again.status === 200 && again.json?.recorded === 0 && again.json?.duplicates === records.length, JSON.stringify(again.json).slice(0, 200));
  const reused = await alloc('POST', '/hubs/hub-late/attendance', hubToken, { batchId: `late-${SEED}-b`, records: [{ ...(good[0] as object), rollNo: good[1]?.rollNo }] });
  check('a record id reused for another roll number is reported, not stored', reused.status === 200 && reused.json?.conflicts === 1 && reused.json?.recorded === 0, JSON.stringify(reused.json).slice(0, 200));
  const summary = await alloc('GET', '/admin/attendance/summary', adminToken);
  check('the summary counts present and absent per centre and shift', summary.status === 200 && summary.json?.records === records.length && summary.json?.present >= good.length && summary.json?.absent === summary.json?.allocated - summary.json?.present, `${summary.json?.present} present, ${summary.json?.absent} absent`);
  const conflicts = await alloc('GET', '/admin/attendance/conflicts', adminToken);
  check('the flagged records can be listed for follow up', conflicts.status === 200 && (conflicts.json?.flagged ?? []).length === (stray ? 2 : 1));
  const after = await Promise.all(seated.slice(0, 10).map(async (a) => JSON.stringify((await alloc('GET', `/applicants/${a.id}/seat`, adminToken)).json)));
  check('late attendance never moves a seat', before.every((s, i) => s === after[i]));
  await auditOk('attendance', alloc('GET', '/admin/audit/attendance', adminToken));
}

async function absentSheets(): Promise<void> {
  phase('Scenario 15: a sheet for a candidate marked absent is held, not scored');
  const target = absentTarget;
  if (!target) {
    check('an applicant is available for the absent check', false, 'none found');
    return;
  }
  const roll = target.roll as string;
  const hubToken = signToken({ sub: 'hub-absent', role: 'hub' }, SECRET);
  const before = (await score('GET', '/admin/scans/summary', adminToken)).json as Record<string, number>;
  const marked = await alloc('POST', '/hubs/hub-absent/attendance', hubToken, {
    batchId: `absent-${SEED}`,
    records: [{ recordId: `abs-${SEED}-1`, rollNo: roll, centreId: target.seat.centreId, scannedAt: new Date(Date.now() - 5 * 3600 * 1000).toISOString(), status: 'ABSENT' }],
  });
  check('a late attendance sheet marks a candidate absent', marked.status === 200 && marked.json?.recorded === 1, JSON.stringify(marked.json).slice(0, 160));
  const openFor = async (): Promise<J[]> => {
    const items = ((await score('GET', '/admin/review?status=OPEN&limit=1000', reviewerToken)).json ?? []) as J[];
    return items.filter((i) => i.rollNo === roll && i.reason === 'ABSENT_CANDIDATE').sort((x, y) => x.id - y.id);
  };
  await waitFor('the already read sheet is held for review', async () => (await openFor()).length === 1, 60000, 500);
  let summary = (await score('GET', '/admin/scans/summary', adminToken)).json as Record<string, number>;
  check('the sheet of the absent candidate leaves the scored set', summary.READ === before.READ - 1 && summary.REVIEW === before.REVIEW + 1, `${summary.READ} read, ${summary.REVIEW} in review`);

  const flipped = [...(target.answers as Mark[])];
  flipped[0] = flipped[0] === 'A' ? 'B' : 'A';
  const hub = new HubClient({ baseUrl: URLS.score, hubId: 'hub-absent', token: hubToken });
  const upload = await hub.uploadBatch(`hub-absent-${SEED}`, [encodeSheet({ roll, answers: flipped })]);
  check('a second sheet for the same absent candidate is accepted by the hub', upload.sent === 1);
  await waitFor('the second sheet is held too', async () => (await openFor()).length === 2, 60000, 500);
  const items = await openFor();
  summary = (await score('GET', '/admin/scans/summary', adminToken)).json as Record<string, number>;
  check('the new sheet is flagged, not read and not scored', items.length === 2 && summary.READ === before.READ - 1 && summary.REVIEW === before.REVIEW + 2, `${summary.READ} read, ${summary.REVIEW} in review`);
  const attendanceSummary = await alloc('GET', '/admin/attendance/summary', adminToken);
  check('the attendance summary shows the candidate as marked absent', attendanceSummary.status === 200 && attendanceSummary.json?.markedAbsent >= 1, `${attendanceSummary.json?.markedAbsent} marked absent`);

  const [original, extra] = items as [J, J];
  const rejected = await score('POST', `/admin/review/${extra.id}/reject`, reviewerToken, { reason: 'extra sheet for a candidate marked absent' });
  const released = await score('POST', `/admin/review/${original.id}/release`, reviewerToken, { note: 'invigilator confirmed the candidate sat the paper' });
  check('a reviewer rejects the extra sheet and releases the original', rejected.status === 200 && released.status === 200, `${rejected.status} and ${released.status}`);
  await waitFor('nothing is left in review', async () => {
    summary = (await score('GET', '/admin/scans/summary', adminToken)).json as Record<string, number>;
    return summary.REVIEW === before.REVIEW;
  }, 60000, 500);
  check('the released sheet is read again and the extra one is rejected', summary.READ === before.READ && summary.REJECTED === before.REJECTED + 1, `${summary.READ} read, ${summary.REJECTED} rejected`);
  await auditOk('scans', score('GET', '/admin/audit/scans', adminToken));
}

async function main(): Promise<void> {
  const started = Date.now();
  console.log('ParikshaHub scenario runner');
  await preflight();
  await registerAndPay();
  await allocate();
  await admitCards();
  await scans();
  await marking();
  await publish();
  await objectionsAndRefunds();
  await laterChecks();
  await lateAttendance();
  await absentSheets();
  await departmentChecks();
  await notificationChecks();
  phase('Final audits');
  await auditOk('fees', reg('GET', '/admin/audit/fees', adminToken));
  await auditOk('allocation', alloc('GET', '/admin/audit/allocation', adminToken));
  await auditOk('admit cards', alloc('GET', '/admin/audit/admit-cards', adminToken));
  await auditOk('scans', score('GET', '/admin/audit/scans', adminToken));
  await auditOk('scoring', score('GET', '/admin/audit/scoring', adminToken));
  await auditOk('results', results('GET', '/admin/audit/results', adminToken));
  await auditOk('attendance', alloc('GET', '/admin/audit/attendance', adminToken));
  await auditOk('notifications', notif('GET', '/admin/audit/notifications', adminToken));
  await setClockOffset(redis, 0);
  await redis.quit();
  const failed = checks.filter((c) => !c.ok);
  if (chaosLog.length > 0) {
    console.log('\nLive kills and speed:');
    for (const line of chaosLog) {
      console.log(`  ${line}`);
    }
  }
  if (repeatedAfterDrop > 0) {
    console.log(`\n${repeatedAfterDrop} requests were sent again after the connection was dropped on the way (the runner does this for everything except registering a new applicant)`);
  }
  console.log(`\n${checks.length - failed.length} of ${checks.length} checks passed in ${Math.round((Date.now() - started) / 1000)} s (seed ${SEED}, ${COUNT} applicants)`);
  for (const f of failed) {
    console.log(`  FAILED: ${f.name} ${f.detail}`);
  }
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch(async (err) => {
  console.error('\nThe runner stopped on an error:', err);
  await setClockOffset(redis, 0).catch(() => undefined);
  process.exit(3);
});

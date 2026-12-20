import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemoryObjectStore } from '../../src/common/objectStore.js';
import { startAllocationHarness, type AllocationHarness } from '../helpers/allocationHarness.js';

const SEED_COUNT = Number(process.env.ALLOC_SEEDS ?? 6);
const STEPS = Number(process.env.ALLOC_STEPS ?? 40);
const FIRST_SEED = Number(process.env.ALLOC_FIRST_SEED ?? 1);
const seeds = Array.from({ length: SEED_COUNT }, (_, i) => FIRST_SEED + i);
const DISTRICTS = ['D0', 'D1', 'D2', 'D3'];

function rng(seed: number): () => number {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface CentreSpec {
  id: string;
  district: string;
  slots: { shift: number; seats: number; groundFloorSeats: number; scribeSeats: number }[];
}

interface ApplicantSpec {
  id: string;
  prefs: [string, string, string];
  needsGroundFloor: boolean;
  needsScribe: boolean;
  appliedAt: string;
}

type Action =
  | { kind: 'add'; applicants: ApplicantSpec[] }
  | { kind: 'run' }
  | { kind: 'runTogether'; copies: number }
  | { kind: 'rerun' }
  | { kind: 'cancel'; centre: string };

interface Plan {
  centres: CentreSpec[];
  actions: Action[];
}

function makePlan(seed: number): Plan {
  const rand = rng(seed * 7919);
  const pick = (n: number) => Math.floor(rand() * n);
  const centres: CentreSpec[] = [];
  const centreCount = 3 + pick(4);
  for (let c = 0; c < centreCount; c += 1) {
    const shifts = [1, 2, 3].filter(() => rand() < 0.7);
    if (shifts.length === 0) {
      shifts.push(1 + pick(3));
    }
    centres.push({
      id: `c${c}`,
      district: DISTRICTS[pick(DISTRICTS.length)] as string,
      slots: shifts.map((shift) => {
        const seats = 3 + pick(8);
        return {
          shift,
          seats,
          groundFloorSeats: pick(Math.min(seats, 2) + 1),
          scribeSeats: pick(Math.min(seats, 2) + 1),
        };
      }),
    });
  }
  let applicantNo = 0;
  const cancelled = new Set<string>();
  const actions: Action[] = [];
  for (let i = 0; i < STEPS; i += 1) {
    const roll = rand();
    if (roll < 0.4) {
      const applicants: ApplicantSpec[] = [];
      const n = 1 + pick(4);
      for (let k = 0; k < n; k += 1) {
        applicantNo += 1;
        const order = [...DISTRICTS].sort(() => rand() - 0.5);
        applicants.push({
          id: `00000000-0000-4000-a000-${String(seed * 100000 + applicantNo).padStart(12, '0')}`,
          prefs: [order[0] as string, order[1] as string, order[2] as string],
          needsGroundFloor: rand() < 0.15,
          needsScribe: rand() < 0.1,
          appliedAt: new Date(Date.UTC(2026, 11, 1, 0, 0, pick(50))).toISOString(),
        });
      }
      actions.push({ kind: 'add', applicants });
    } else if (roll < 0.6) {
      actions.push({ kind: 'run' });
    } else if (roll < 0.7) {
      actions.push({ kind: 'runTogether', copies: 2 + pick(3) });
    } else if (roll < 0.85) {
      actions.push({ kind: 'rerun' });
    } else if (cancelled.size < Math.floor(centres.length / 2)) {
      const live = centres.filter((c) => !cancelled.has(c.id));
      const gone = (live[pick(live.length)] as CentreSpec).id;
      cancelled.add(gone);
      actions.push({ kind: 'cancel', centre: gone });
    } else {
      actions.push({ kind: 'run' });
    }
  }
  actions.push({ kind: 'run' });
  return { centres, actions };
}

interface Snapshot {
  seats: [string, string][];
  unallocated: string[];
}

let h: AllocationHarness;

beforeAll(async () => {
  h = await startAllocationHarness({ store: new MemoryObjectStore() });
});

afterAll(async () => {
  await h.close();
});

async function snapshot(): Promise<Snapshot> {
  const seated = await h.pool.query(
    `SELECT sa.applicant_id, s.centre_id, s.shift, sa.pref_rank
     FROM seat_assignments sa JOIN slots s ON s.id = sa.slot_id
     ORDER BY sa.applicant_id`,
  );
  const open = await h.pool.query(`SELECT applicant_id FROM unallocated ORDER BY applicant_id`);
  return {
    seats: seated.rows.map((r) => [r.applicant_id as string, `${r.centre_id}/${r.shift}/${r.pref_rank}`]),
    unallocated: open.rows.map((r) => r.applicant_id as string),
  };
}

async function checkInvariants(label: string): Promise<void> {
  const audit = await h.service.audit();
  expect(audit.ok, `${label}: audit ${JSON.stringify(audit)}`).toBe(true);
  const over = await h.pool.query(
    `SELECT s.id FROM slots s
     LEFT JOIN (SELECT slot_id, count(*) AS n FROM seat_assignments GROUP BY slot_id) x ON x.slot_id = s.id
     WHERE COALESCE(x.n, 0) > s.seats`,
  );
  expect(over.rows, `${label}: a centre and shift holds more candidates than it has seats`).toEqual([]);
  const twice = await h.pool.query(
    `SELECT applicant_id FROM seat_assignments GROUP BY applicant_id HAVING count(*) > 1`,
  );
  expect(twice.rows, `${label}: a candidate holds two seats`).toEqual([]);
  const waste = await h.pool.query(
    `SELECT u.applicant_id FROM unallocated u JOIN applicants a ON a.id = u.applicant_id
     WHERE NOT a.needs_ground_floor AND NOT a.needs_scribe
       AND EXISTS (SELECT 1 FROM slots s JOIN centres c ON c.id = s.centre_id WHERE c.status = 'ACTIVE' AND s.allocated < s.seats)`,
  );
  expect(waste.rows, `${label}: someone with no special need was left without a seat while a seat was free`).toEqual([]);
  const unmet = await h.pool.query(
    `SELECT a.id FROM seat_assignments sa
     JOIN applicants a ON a.id = sa.applicant_id
     JOIN slots s ON s.id = sa.slot_id
     WHERE (a.needs_ground_floor AND s.ground_floor_seats = 0) OR (a.needs_scribe AND s.scribe_seats = 0)`,
  );
  expect(unmet.rows, `${label}: an accessibility need was not met`).toEqual([]);
}

async function execute(plan: Plan): Promise<Snapshot> {
  await h.resetState();
  for (const c of plan.centres) {
    await h.addCentre(c.id, c.district, c.slots);
  }
  for (let i = 0; i < plan.actions.length; i += 1) {
    const action = plan.actions[i] as Action;
    const label = `step ${i} ${action.kind}`;
    if (action.kind === 'add') {
      for (const a of action.applicants) {
        await h.addApplicant(a);
      }
    } else if (action.kind === 'run') {
      await h.service.runFull();
      expect((await h.service.audit()).pendingApplicants, `${label}: someone has no seat and no flag`).toBe(0);
    } else if (action.kind === 'runTogether') {
      await Promise.all(Array.from({ length: action.copies }, () => h.service.runFull()));
      expect((await h.service.audit()).pendingApplicants, `${label}: someone has no seat and no flag`).toBe(0);
    } else if (action.kind === 'rerun') {
      await h.service.runFull();
      const before = await snapshot();
      const again = await h.service.runFull();
      const after = await snapshot();
      expect(again.assigned, `${label}: a rerun on the same data seated someone new`).toBe(0);
      expect(after, `${label}: a rerun on the same data changed the result`).toEqual(before);
    } else {
      const before = await snapshot();
      const centreOf = (id: string) => before.seats.find(([a]) => a === id)?.[1]?.split('/')[0];
      let cancelled = true;
      try {
        await h.service.cancelCentre(action.centre);
      } catch {
        cancelled = false;
      }
      if (cancelled) {
        const after = await snapshot();
        const afterSeat = new Map(after.seats);
        for (const [id, seat] of before.seats) {
          if (centreOf(id) !== action.centre) {
            expect(afterSeat.get(id), `${label}: someone who did not need to move was moved`).toBe(seat);
          }
        }
      }
    }
    await checkInvariants(label);
  }
  return snapshot();
}

describe('random action sequences on allocation (invariants 2 and 3)', () => {
  it.each(seeds)(
    'seed %i: no centre overfilled, one seat each, needs met, reruns and replays identical',
    async (seed) => {
      const plan = makePlan(seed);
      const first = await execute(plan);
      expect(first.seats.length, 'this seed seated nobody, so it proves little').toBeGreaterThan(0);
      const second = await execute(plan);
      expect(second, 'the same actions on the same data gave a different allocation').toEqual(first);
      const applicants = plan.actions.reduce((n, a) => n + (a.kind === 'add' ? a.applicants.length : 0), 0);
      process.stdout.write(
        `allocation seed ${seed}: ${plan.actions.length} random steps, ${applicants} applicants, ${first.seats.length} seated, ${first.unallocated.length} unallocated, replay identical\n`,
      );
    },
    180000,
  );
});

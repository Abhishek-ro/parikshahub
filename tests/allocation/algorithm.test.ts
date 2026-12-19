import { describe, expect, it } from 'vitest';
import {
  allocate,
  preferredShiftIndex,
  type CandidateInput,
  type SlotInput,
} from '../../src/services/allocation/algorithm.js';

let nextId = 1;
function uid(): string {
  const n = nextId;
  nextId += 1;
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

function cand(overrides: Partial<CandidateInput> & { prefs: string[] }): CandidateInput {
  return {
    id: uid(),
    needsGroundFloor: false,
    needsScribe: false,
    appliedAtMs: 1000,
    ...overrides,
  };
}

function slot(id: number, district: string, overrides: Partial<SlotInput> = {}): SlotInput {
  return {
    id,
    centreId: `${district}-c${id}`,
    district,
    shift: 1,
    freeSeats: 1,
    freeGroundFloor: 0,
    freeScribe: 0,
    ...overrides,
  };
}

function seatOf(result: ReturnType<typeof allocate>, c: CandidateInput) {
  return result.assignments.find((a) => a.applicantId === c.id);
}

describe('allocation rounds', () => {
  it('gives a later applicant their first choice before an earlier applicant gets a second choice', () => {
    const early = cand({ prefs: ['Y', 'X', 'Z'], appliedAtMs: 1000 });
    const late = cand({ prefs: ['X', 'Y', 'Z'], appliedAtMs: 2000 });
    const slots = [slot(1, 'X'), slot(2, 'Z')];
    const result = allocate([early, late], slots);
    expect(seatOf(result, late)?.slotId).toBe(1);
    expect(seatOf(result, late)?.prefRank).toBe(1);
    expect(seatOf(result, early)?.slotId).toBe(2);
    expect(seatOf(result, early)?.prefRank).toBe(3);
  });

  it('breaks ties in the same round by application time, then by applicant id', () => {
    const a = cand({ prefs: ['X', 'Y', 'Z'], appliedAtMs: 500 });
    const b = cand({ prefs: ['X', 'Y', 'Z'], appliedAtMs: 500 });
    const c = cand({ prefs: ['X', 'Y', 'Z'], appliedAtMs: 100 });
    const result = allocate([b, a, c], [slot(1, 'X', { freeSeats: 2 }), slot(2, 'Y')]);
    expect(seatOf(result, c)?.slotId).toBe(1);
    expect(seatOf(result, a)?.slotId).toBe(1);
    expect(seatOf(result, b)?.slotId).toBe(2);
  });

  it('serves candidates with special needs before everyone else', () => {
    const regular = cand({ prefs: ['X', 'Y', 'Z'], appliedAtMs: 100 });
    const needsGround = cand({ prefs: ['X', 'Y', 'Z'], appliedAtMs: 9000, needsGroundFloor: true });
    const result = allocate([regular, needsGround], [slot(1, 'X', { freeSeats: 1, freeGroundFloor: 1 })]);
    expect(seatOf(result, needsGround)?.slotId).toBe(1);
    expect(seatOf(result, regular)).toBeUndefined();
    expect(result.unallocated).toEqual([regular.id]);
  });

  it('never seats a candidate who needs a ground floor or scribe where there is none', () => {
    const needs = cand({ prefs: ['X', 'Y', 'Z'], needsGroundFloor: true, needsScribe: true });
    const result = allocate(
      [needs],
      [slot(1, 'X', { freeSeats: 5 }), slot(2, 'Y', { freeSeats: 5, freeGroundFloor: 5 })],
    );
    expect(result.assignments).toEqual([]);
    expect(result.unallocated).toEqual([needs.id]);
  });

  it('uses seats outside the three districts only after every preference round is done', () => {
    const lost = cand({ prefs: ['A', 'B', 'C'], appliedAtMs: 100 });
    const wantsQ = cand({ prefs: ['A', 'B', 'Q'], appliedAtMs: 9000 });
    const slots = [slot(1, 'Q')];
    const result = allocate([lost, wantsQ], slots);
    expect(seatOf(result, wantsQ)?.slotId).toBe(1);
    expect(seatOf(result, wantsQ)?.prefRank).toBe(3);
    expect(seatOf(result, lost)).toBeUndefined();
  });

  it('flags outside-preference seats and picks the lowest district name first', () => {
    const c = cand({ prefs: ['A', 'B', 'C'] });
    const result = allocate([c], [slot(1, 'M'), slot(2, 'D')]);
    expect(seatOf(result, c)?.slotId).toBe(2);
    expect(seatOf(result, c)?.prefRank).toBe(4);
  });

  it('leaves a candidate unallocated when nothing is free anywhere', () => {
    const c = cand({ prefs: ['A', 'B', 'C'] });
    const result = allocate([c], [slot(1, 'A', { freeSeats: 0 })]);
    expect(result.unallocated).toEqual([c.id]);
    expect(result.assignments).toEqual([]);
  });

  it('prefers the shift chosen by the applicant id hash and falls back to the next shift', () => {
    const c = cand({ prefs: ['A', 'B', 'C'] });
    const preferred = preferredShiftIndex(c.id, 2) + 1;
    const other = preferred === 1 ? 2 : 1;
    const both = [
      slot(1, 'A', { shift: 1, freeSeats: 3 }),
      slot(2, 'A', { shift: 2, freeSeats: 3 }),
    ];
    const first = allocate([c], both);
    const firstSlot = both.find((s) => s.id === first.assignments[0]?.slotId);
    expect(firstSlot?.shift).toBe(preferred);

    const onlyOther = both.map((s) => (s.shift === preferred ? { ...s, freeSeats: 0 } : s));
    const second = allocate([c], onlyOther);
    const secondSlot = onlyOther.find((s) => s.id === second.assignments[0]?.slotId);
    expect(secondSlot?.shift).toBe(other);
  });

  it('gives the same result whatever order the input arrives in', () => {
    const slots = [
      slot(1, 'A', { freeSeats: 3 }),
      slot(2, 'B', { freeSeats: 3, shift: 2 }),
      slot(3, 'C', { freeSeats: 3 }),
    ];
    const list = Array.from({ length: 12 }, (_, i) =>
      cand({ prefs: ['A', 'B', 'C'], appliedAtMs: 100 + (i % 4) }),
    );
    const forward = allocate(list, slots);
    const backward = allocate([...list].reverse(), [...slots].reverse());
    expect(backward).toEqual(forward);
  });
});

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('random inputs', () => {
  it('keeps every invariant over many seeded random scenarios', () => {
    for (let seed = 1; seed <= 150; seed += 1) {
      const rand = mulberry32(seed);
      const pick = (n: number) => Math.floor(rand() * n);
      const districtCount = 2 + pick(5);
      const districts = Array.from({ length: districtCount }, (_, i) => `D${i}`);
      const slots: SlotInput[] = [];
      const slotCount = 1 + pick(10);
      for (let i = 0; i < slotCount; i += 1) {
        const freeSeats = pick(8);
        slots.push({
          id: i + 1,
          centreId: `c${i}`,
          district: districts[pick(districtCount)] ?? 'D0',
          shift: 1 + pick(3),
          freeSeats,
          freeGroundFloor: Math.min(pick(4), freeSeats),
          freeScribe: Math.min(pick(3), freeSeats),
        });
      }
      const candidateCount = pick(60);
      const candidates: CandidateInput[] = [];
      for (let i = 0; i < candidateCount; i += 1) {
        const prefs = [...districts].sort(() => rand() - 0.5).slice(0, Math.min(3, districtCount));
        while (prefs.length < 3) {
          prefs.push(`missing${prefs.length}`);
        }
        candidates.push({
          id: `00000000-0000-4000-9000-${String(seed * 1000 + i).padStart(12, '0')}`,
          prefs,
          needsGroundFloor: rand() < 0.15,
          needsScribe: rand() < 0.1,
          appliedAtMs: pick(20),
        });
      }

      const result = allocate(candidates, slots);

      const seen = new Set<string>();
      const used = new Map<number, { n: number; g: number; sc: number }>();
      for (const a of result.assignments) {
        expect(seen.has(a.applicantId)).toBe(false);
        seen.add(a.applicantId);
        const c = candidates.find((x) => x.id === a.applicantId);
        const u = used.get(a.slotId) ?? { n: 0, g: 0, sc: 0 };
        u.n += 1;
        u.g += c?.needsGroundFloor ? 1 : 0;
        u.sc += c?.needsScribe ? 1 : 0;
        used.set(a.slotId, u);
        const s = slots.find((x) => x.id === a.slotId);
        if (a.prefRank <= 3) {
          expect(s?.district).toBe(c?.prefs[a.prefRank - 1]);
        }
      }
      for (const [slotId, u] of used) {
        const s = slots.find((x) => x.id === slotId);
        expect(u.n).toBeLessThanOrEqual(s?.freeSeats ?? 0);
        expect(u.g).toBeLessThanOrEqual(s?.freeGroundFloor ?? 0);
        expect(u.sc).toBeLessThanOrEqual(s?.freeScribe ?? 0);
      }
      expect(seen.size + result.unallocated.length).toBe(candidates.length);
      for (const id of result.unallocated) {
        expect(seen.has(id)).toBe(false);
      }

      const remaining = new Map(
        slots.map((s) => {
          const u = used.get(s.id) ?? { n: 0, g: 0, sc: 0 };
          const freeSeats = s.freeSeats - u.n;
          return [
            s.id,
            {
              freeSeats,
              freeGroundFloor: Math.min(s.freeGroundFloor - u.g, freeSeats),
              freeScribe: Math.min(s.freeScribe - u.sc, freeSeats),
            },
          ];
        }),
      );
      for (const id of result.unallocated) {
        const c = candidates.find((x) => x.id === id);
        for (const [slotId, free] of remaining) {
          const compatible =
            free.freeSeats > 0 &&
            (!c?.needsGroundFloor || free.freeGroundFloor > 0) &&
            (!c?.needsScribe || free.freeScribe > 0);
          expect(compatible, `seed ${seed}: ${id} unallocated but slot ${slotId} fits`).toBe(false);
        }
      }

      const shuffled = allocate([...candidates].reverse(), [...slots].reverse());
      expect(shuffled).toEqual(result);
    }
  });
});

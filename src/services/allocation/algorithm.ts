import { createHash } from 'node:crypto';

export type PrefRank = 1 | 2 | 3 | 4;

export interface CandidateInput {
  id: string;
  prefs: string[];
  needsGroundFloor: boolean;
  needsScribe: boolean;
  appliedAtMs: number;
}

export interface SlotInput {
  id: number;
  centreId: string;
  district: string;
  shift: number;
  freeSeats: number;
  freeGroundFloor: number;
  freeScribe: number;
}

export interface Assignment {
  applicantId: string;
  slotId: number;
  prefRank: PrefRank;
}

export interface AllocationResult {
  assignments: Assignment[];
  unallocated: string[];
}

export function preferredShiftIndex(applicantId: string, shiftCount: number): number {
  const digest = createHash('sha256').update(applicantId).digest();
  return digest.readUInt32BE(0) % shiftCount;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function compareCandidates(a: CandidateInput, b: CandidateInput): number {
  return a.appliedAtMs - b.appliedAtMs || compareText(a.id, b.id);
}

function needsSpecial(c: CandidateInput): boolean {
  return c.needsGroundFloor || c.needsScribe;
}

function fits(slot: SlotInput, c: CandidateInput): boolean {
  return (
    slot.freeSeats > 0 &&
    (!c.needsGroundFloor || slot.freeGroundFloor > 0) &&
    (!c.needsScribe || slot.freeScribe > 0)
  );
}

function take(slot: SlotInput, c: CandidateInput): void {
  slot.freeSeats -= 1;
  if (c.needsGroundFloor) {
    slot.freeGroundFloor -= 1;
  }
  if (c.needsScribe) {
    slot.freeScribe -= 1;
  }
  slot.freeGroundFloor = Math.min(slot.freeGroundFloor, slot.freeSeats);
  slot.freeScribe = Math.min(slot.freeScribe, slot.freeSeats);
}

export function allocate(candidateList: CandidateInput[], slotList: SlotInput[]): AllocationResult {
  const slots = slotList
    .map((s) => ({ ...s }))
    .sort((a, b) => compareText(a.centreId, b.centreId) || a.id - b.id);
  const shifts = [...new Set(slots.map((s) => s.shift))].sort((a, b) => a - b);
  const byDistrict = new Map<string, Map<number, SlotInput[]>>();
  for (const slot of slots) {
    let shiftMap = byDistrict.get(slot.district);
    if (!shiftMap) {
      shiftMap = new Map();
      byDistrict.set(slot.district, shiftMap);
    }
    const group = shiftMap.get(slot.shift);
    if (group) {
      group.push(slot);
    } else {
      shiftMap.set(slot.shift, [slot]);
    }
  }
  const districts = [...byDistrict.keys()].sort(compareText);

  const candidates = [...candidateList].sort(compareCandidates);
  const special = candidates.filter(needsSpecial);
  const regular = candidates.filter((c) => !needsSpecial(c));
  const startShift = new Map<string, number>();
  if (shifts.length > 0) {
    for (const c of candidates) {
      startShift.set(c.id, preferredShiftIndex(c.id, shifts.length));
    }
  }

  const assignments: Assignment[] = [];
  const assigned = new Set<string>();

  function place(c: CandidateInput, district: string): SlotInput | null {
    const shiftMap = byDistrict.get(district);
    if (!shiftMap) {
      return null;
    }
    const start = startShift.get(c.id) ?? 0;
    for (let k = 0; k < shifts.length; k += 1) {
      const shift = shifts[(start + k) % shifts.length];
      const group = shift === undefined ? undefined : shiftMap.get(shift);
      if (!group) {
        continue;
      }
      let best: SlotInput | null = null;
      for (const slot of group) {
        if (fits(slot, c) && (best === null || slot.freeSeats > best.freeSeats)) {
          best = slot;
        }
      }
      if (best) {
        return best;
      }
    }
    return null;
  }

  function assign(c: CandidateInput, slot: SlotInput, prefRank: PrefRank): void {
    take(slot, c);
    assigned.add(c.id);
    assignments.push({ applicantId: c.id, slotId: slot.id, prefRank });
  }

  for (const group of [special, regular]) {
    for (const rank of [1, 2, 3] as const) {
      for (const c of group) {
        if (assigned.has(c.id)) {
          continue;
        }
        const district = c.prefs[rank - 1];
        const slot = district === undefined ? null : place(c, district);
        if (slot) {
          assign(c, slot, rank);
        }
      }
    }
  }

  for (const c of [...special, ...regular]) {
    if (assigned.has(c.id)) {
      continue;
    }
    for (const district of districts) {
      if (c.prefs.includes(district)) {
        continue;
      }
      const slot = place(c, district);
      if (slot) {
        assign(c, slot, 4);
        break;
      }
    }
  }

  const unallocated = [...special, ...regular].filter((c) => !assigned.has(c.id)).map((c) => c.id);
  return { assignments, unallocated };
}

export function inputHash(candidates: CandidateInput[], slots: SlotInput[]): string {
  const hash = createHash('sha256');
  for (const c of [...candidates].sort(compareCandidates)) {
    hash.update(
      `${c.id}|${c.prefs.join(',')}|${c.needsGroundFloor ? 1 : 0}${c.needsScribe ? 1 : 0}|${c.appliedAtMs}\n`,
    );
  }
  hash.update('--slots--\n');
  const ordered = [...slots].sort((a, b) => compareText(a.centreId, b.centreId) || a.shift - b.shift);
  for (const s of ordered) {
    hash.update(
      `${s.centreId}|${s.district}|${s.shift}|${s.freeSeats}|${s.freeGroundFloor}|${s.freeScribe}\n`,
    );
  }
  return hash.digest('hex');
}

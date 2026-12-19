import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildEnvelope } from '../../src/common/events.js';
import { relayOnce } from '../../src/common/outbox.js';
import { createRedis, type Redis } from '../../src/common/redis.js';
import { redisUrl } from '../../src/common/services.js';
import { startConsumer } from '../../src/common/streams.js';
import { createLogger } from '../../src/common/logger.js';
import { sleep } from '../../src/common/util.js';
import { MemoryObjectStore } from '../../src/common/objectStore.js';
import { startAllocationHarness, type AllocationHarness } from '../helpers/allocationHarness.js';
import { startHarness, type Harness } from '../helpers/harness.js';

let h: AllocationHarness;

beforeAll(async () => {
  h = await startAllocationHarness({ store: new MemoryObjectStore() });
});

afterAll(async () => {
  await h.close();
});

beforeEach(async () => {
  await h.resetState();
});

async function seedWorld(): Promise<string[]> {
  await h.addCentre('ranchi-1', 'Ranchi', [
    { shift: 1, seats: 4, groundFloorSeats: 1, scribeSeats: 1 },
    { shift: 2, seats: 4, groundFloorSeats: 1, scribeSeats: 1 },
  ]);
  await h.addCentre('ranchi-2', 'Ranchi', [
    { shift: 1, seats: 3 },
    { shift: 2, seats: 3 },
  ]);
  await h.addCentre('bokaro-1', 'Bokaro', [
    { shift: 1, seats: 3, groundFloorSeats: 1 },
    { shift: 2, seats: 3, groundFloorSeats: 1 },
  ]);
  await h.addCentre('dhanbad-1', 'Dhanbad', [
    { shift: 1, seats: 2 },
    { shift: 2, seats: 2 },
  ]);
  await h.addCentre('dhanbad-2', 'Dhanbad', [
    { shift: 1, seats: 3 },
    { shift: 2, seats: 3 },
  ]);
  const ids: string[] = [];
  const prefs: [string, string, string][] = [
    ['Ranchi', 'Bokaro', 'Dhanbad'],
    ['Bokaro', 'Ranchi', 'Dhanbad'],
    ['Dhanbad', 'Ranchi', 'Bokaro'],
  ];
  for (let i = 0; i < 24; i += 1) {
    ids.push(
      await h.addApplicant({
        prefs: prefs[i % 3],
        needsGroundFloor: i === 5,
        needsScribe: i === 11,
      }),
    );
  }
  return ids;
}

describe('ingestion', () => {
  it('stores an application once even when the event is delivered twice', async () => {
    const id = randomUUID();
    const event = buildEnvelope(
      'registration',
      {
        type: 'ApplicationCompleted',
        aggregateId: id,
        payload: {
          applicantId: id,
          fullName: 'Dup',
          dateOfBirth: '2000-02-02',
          districtPreferences: ['A', 'B', 'C'],
          needsGroundFloor: false,
          needsScribe: false,
          appliedAt: '2026-12-01T00:00:00.000Z',
        },
      },
      new Date(),
    );
    expect(await h.service.handleRegistrationEvent(event)).toBe(true);
    expect(await h.service.handleRegistrationEvent(event)).toBe(false);
    const count = await h.pool.query('SELECT count(*)::int AS n FROM applicants');
    expect(count.rows[0].n).toBe(1);
  });

  it('ignores event types it does not care about', async () => {
    const event = buildEnvelope(
      'registration',
      { type: 'FeePaid', aggregateId: randomUUID(), payload: { applicantId: randomUUID() } },
      new Date(),
    );
    expect(await h.service.handleRegistrationEvent(event)).toBe(false);
  });
});

describe('scenario 2: allocation run', () => {
  it('gives every applicant one seat or an explicit unallocated flag, within every limit', async () => {
    const ids = await seedWorld();
    const run = await h.api('POST', '/admin/allocation/runs', { token: h.adminToken() });
    expect(run.status).toBe(201);
    expect(run.json.scope).toBe(24);
    expect(run.json.assigned).toBe(24);
    expect(run.json.unallocated).toBe(0);

    const audit = await h.api('GET', '/admin/audit/allocation', { token: h.adminToken() });
    expect(audit.json.ok).toBe(true);
    expect(audit.json.pendingApplicants).toBe(0);

    const seats = await h.seats();
    const unallocated = await h.service.listUnallocated(100);
    expect(seats.size + unallocated.length).toBe(ids.length);
    const capacity = await h.pool.query('SELECT sum(seats)::int AS total FROM slots');
    expect(seats.size).toBeLessThanOrEqual(capacity.rows[0].total);
    expect(seats.size).toBe(Math.min(ids.length, capacity.rows[0].total));
  });

  it('seats the ground floor and scribe candidates in slots that have those seats', async () => {
    const ids = await seedWorld();
    await h.api('POST', '/admin/allocation/runs', { token: h.adminToken() });
    const rows = await h.pool.query(
      `SELECT a.id, a.needs_ground_floor, a.needs_scribe, s.ground_floor_seats, s.scribe_seats
       FROM seat_assignments sa
       JOIN applicants a ON a.id = sa.applicant_id
       JOIN slots s ON s.id = sa.slot_id
       WHERE a.needs_ground_floor OR a.needs_scribe`,
    );
    expect(rows.rowCount).toBe(2);
    for (const r of rows.rows) {
      if (r.needs_ground_floor) {
        expect(r.ground_floor_seats).toBeGreaterThan(0);
      }
      if (r.needs_scribe) {
        expect(r.scribe_seats).toBeGreaterThan(0);
      }
    }
    expect(ids).toHaveLength(24);
  });

  it('does nothing on a second run and never moves someone who already has a seat', async () => {
    await seedWorld();
    await h.api('POST', '/admin/allocation/runs', { token: h.adminToken() });
    const before = await h.seats();
    const second = await h.api('POST', '/admin/allocation/runs', { token: h.adminToken() });
    expect(second.json.scope).toBe(24 - before.size);
    expect(second.json.assigned).toBe(0);
    const after = await h.seats();
    expect(after.size).toBe(before.size);
    for (const [id, seat] of before) {
      expect(after.get(id)).toEqual(seat);
    }
  });

  it('allocates late applicants into remaining seats on the next run', async () => {
    await h.addCentre('only', 'A', [{ shift: 1, seats: 5 }]);
    for (let i = 0; i < 3; i += 1) {
      await h.addApplicant({ prefs: ['A', 'B', 'C'] });
    }
    const first = await h.service.runFull();
    expect(first.assigned).toBe(3);
    for (let i = 0; i < 4; i += 1) {
      await h.addApplicant({ prefs: ['A', 'B', 'C'] });
    }
    const second = await h.service.runFull();
    expect(second.scope).toBe(4);
    expect(second.assigned).toBe(2);
    expect(second.unallocated).toBe(2);
    const audit = await h.service.audit();
    expect(audit.ok).toBe(true);
    const slot = await h.pool.query('SELECT allocated, seats FROM slots');
    expect(slot.rows[0]).toEqual({ allocated: 5, seats: 5 });
  });

  it('produces the same seats for the same input however it arrives', async () => {
    const buildWorld = async (reverse: boolean) => {
      await h.resetState();
      await h.addCentre('c1', 'A', [{ shift: 1, seats: 3 }, { shift: 2, seats: 3 }]);
      await h.addCentre('c2', 'B', [{ shift: 1, seats: 3 }, { shift: 2, seats: 3 }]);
      const spec = Array.from({ length: 16 }, (_, i) => ({
        id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
        prefs: (i % 2 === 0 ? ['A', 'B', 'C'] : ['B', 'A', 'C']) as [string, string, string],
        appliedAt: new Date(Date.UTC(2026, 11, 1, 0, 0, i % 5)).toISOString(),
      }));
      for (const s of reverse ? [...spec].reverse() : spec) {
        await h.addApplicant(s);
      }
      const run = await h.service.runFull();
      const seated = await h.pool.query(
        `SELECT sa.applicant_id, s.centre_id, s.shift, sa.pref_rank
         FROM seat_assignments sa JOIN slots s ON s.id = sa.slot_id
         ORDER BY sa.applicant_id`,
      );
      return {
        hash: run.inputHash,
        seats: seated.rows.map((r) => `${r.applicant_id}:${r.centre_id}:${r.shift}:${r.pref_rank}`),
      };
    };
    const forward = await buildWorld(false);
    const backward = await buildWorld(true);
    expect(backward.hash).toBe(forward.hash);
    expect(forward.seats).toHaveLength(12);
    expect(backward.seats).toEqual(forward.seats);
  });

  it('serialises concurrent runs so nobody is seated twice and no centre overflows', async () => {
    await seedWorld();
    const runs = await Promise.all(Array.from({ length: 4 }, () => h.service.runFull()));
    const total = runs.reduce((n, r) => n + r.assigned, 0);
    const seats = await h.seats();
    expect(total).toBe(seats.size);
    expect(new Set(runs.map((r) => r.seq)).size).toBe(4);
    const audit = await h.service.audit();
    expect(audit.ok).toBe(true);
    expect(audit.pendingApplicants).toBe(0);
  });

  it('refuses over-booking and double seating at the database level', async () => {
    await h.addCentre('c1', 'A', [{ shift: 1, seats: 1 }]);
    const a = await h.addApplicant({ prefs: ['A', 'B', 'C'] });
    await h.service.runFull();
    await expect(h.pool.query('UPDATE slots SET allocated = seats + 1')).rejects.toThrow();
    const slot = await h.pool.query('SELECT id FROM slots');
    const run = await h.pool.query('SELECT id FROM allocation_runs');
    await expect(
      h.pool.query(
        `INSERT INTO seat_assignments (applicant_id, slot_id, run_id, pref_rank) VALUES ($1, $2, $3, 1)`,
        [a, slot.rows[0].id, run.rows[0].id],
      ),
    ).rejects.toThrow();
  });

  it('refuses to shrink a slot below the seats already given out', async () => {
    await h.addCentre('c1', 'A', [{ shift: 1, seats: 3 }]);
    for (let i = 0; i < 3; i += 1) {
      await h.addApplicant({ prefs: ['A', 'B', 'C'] });
    }
    await h.service.runFull();
    const res = await h.api('PUT', '/admin/centres/c1', {
      token: h.adminToken(),
      body: { name: 'Centre c1', district: 'A', slots: [{ shift: 1, seats: 2 }] },
    });
    expect(res.status).toBe(409);
  });

  it('emits one event per seat, per unallocated candidate and per run', async () => {
    await h.addCentre('c1', 'A', [{ shift: 1, seats: 2 }]);
    for (let i = 0; i < 3; i += 1) {
      await h.addApplicant({ prefs: ['A', 'B', 'C'] });
    }
    await h.service.runFull();
    expect(await h.events('SeatAllocated')).toHaveLength(2);
    expect(await h.events('ApplicantUnallocated')).toHaveLength(1);
    const completed = await h.events('AllocationRunCompleted');
    expect(completed).toHaveLength(1);
    expect(completed[0]?.payload.assigned).toBe(2);
  });
});

describe('scenario 3: centre cancellation', () => {
  it('moves only the cancelled centre candidates and leaves every other seat alone', async () => {
    await seedWorld();
    await h.service.runFull();
    const before = await h.seats();
    const inCancelled = await h.pool.query(
      `SELECT sa.applicant_id FROM seat_assignments sa JOIN slots s ON s.id = sa.slot_id
       WHERE s.centre_id = 'ranchi-2'`,
    );
    const moved = new Set(inCancelled.rows.map((r) => r.applicant_id as string));
    expect(moved.size).toBeGreaterThan(0);

    const res = await h.api('POST', '/admin/centres/ranchi-2/cancel', { token: h.adminToken() });
    expect(res.status).toBe(200);
    expect(res.json.kind).toBe('CANCELLATION');
    expect(res.json.scope).toBe(moved.size);

    const after = await h.seats();
    for (const [id, seat] of before) {
      if (!moved.has(id)) {
        expect(after.get(id)).toEqual(seat);
      }
    }
    const stillInCancelled = await h.pool.query(
      `SELECT count(*)::int AS n FROM seat_assignments sa JOIN slots s ON s.id = sa.slot_id
       WHERE s.centre_id = 'ranchi-2'`,
    );
    expect(stillInCancelled.rows[0].n).toBe(0);
    const unallocated = await h.service.listUnallocated(100);
    const resolved = [...moved].filter((id) => after.has(id) || unallocated.some((u) => u.applicantId === id));
    expect(resolved).toHaveLength(moved.size);
    const audit = await h.service.audit();
    expect(audit.ok).toBe(true);
    expect(audit.pendingApplicants).toBe(0);
    const seatEvents = await h.events('SeatAllocated');
    const replacement = seatEvents.filter((e) => e.payload.replacesCentreId === 'ranchi-2');
    const lost = (await h.events('ApplicantUnallocated')).filter((e) => e.payload.replacesCentreId === 'ranchi-2');
    expect(replacement.length + lost.length).toBe(moved.size);
    expect((await h.events('CentreCancelled'))).toHaveLength(1);
  });

  it('rejects cancelling the same centre twice and unknown centres', async () => {
    await h.addCentre('c1', 'A', [{ shift: 1, seats: 1 }]);
    expect((await h.api('POST', '/admin/centres/c1/cancel', { token: h.adminToken() })).status).toBe(200);
    expect((await h.api('POST', '/admin/centres/c1/cancel', { token: h.adminToken() })).status).toBe(409);
    expect((await h.api('POST', '/admin/centres/nope/cancel', { token: h.adminToken() })).status).toBe(404);
  });
});

describe('access control', () => {
  it('lets a candidate see only their own seat and keeps admin endpoints closed', async () => {
    await h.addCentre('c1', 'A', [{ shift: 1, seats: 5 }]);
    const a = await h.addApplicant({ prefs: ['A', 'B', 'C'] });
    const b = await h.addApplicant({ prefs: ['A', 'B', 'C'] });
    await h.service.runFull();

    const tokenA = h.tokenFor(a, 'candidate');
    const own = await h.api('GET', `/applicants/${a}/seat`, { token: tokenA });
    expect(own.status).toBe(200);
    expect(own.json.status).toBe('ALLOCATED');
    expect(own.json.centreId).toBe('c1');
    expect((await h.api('GET', `/applicants/${b}/seat`, { token: tokenA })).status).toBe(403);
    expect((await h.api('GET', `/applicants/${a}/seat`)).status).toBe(401);
    expect((await h.api('POST', '/admin/allocation/runs', { token: tokenA })).status).toBe(403);
    expect((await h.api('GET', '/admin/audit/allocation', { token: tokenA })).status).toBe(403);
    expect((await h.api('PUT', '/admin/centres/x', { token: tokenA, body: {} })).status).toBe(403);
    expect((await h.api('GET', `/applicants/${a}/seat`, { token: h.tokenFor('ops-1', 'ops') })).status).toBe(200);
  });

  it('reports pending and unallocated states honestly', async () => {
    await h.addCentre('c1', 'A', [{ shift: 1, seats: 1 }]);
    const a = await h.addApplicant({ prefs: ['A', 'B', 'C'] });
    const b = await h.addApplicant({ prefs: ['A', 'B', 'C'] });
    const tokenB = h.tokenFor(b, 'candidate');
    expect((await h.api('GET', `/applicants/${b}/seat`, { token: tokenB })).json.status).toBe('PENDING');
    await h.service.runFull();
    expect((await h.api('GET', `/applicants/${a}/seat`, { token: h.tokenFor(a, 'candidate') })).json.status).toBe('ALLOCATED');
    expect((await h.api('GET', `/applicants/${b}/seat`, { token: tokenB })).json.status).toBe('UNALLOCATED');
    const list = await h.api('GET', '/admin/allocation/unallocated', { token: h.adminToken() });
    expect(list.json).toHaveLength(1);
    expect(list.json[0].applicantId).toBe(b);
  });
});

describe('pipeline: registration to allocation through Redis streams', () => {
  let redis: Redis;
  let reg: Harness;

  beforeAll(async () => {
    redis = createRedis(redisUrl());
    reg = await startHarness();
  });

  afterAll(async () => {
    await reg.close();
    redis.disconnect();
  });

  it('carries a completed application from the registration outbox into the allocation database', async () => {
    await reg.resetState();
    const stream = `test.pipeline.${randomUUID()}`;
    const registered = await reg.register({ waiverEligible: true, needsGroundFloor: true });

    const relayed = await relayOnce({
      pool: reg.pool,
      redis,
      producer: 'registration',
      stream,
    });
    expect(relayed).toBeGreaterThanOrEqual(3);

    const consumer = startConsumer({
      redis,
      stream,
      group: 'allocation',
      consumer: 'test-1',
      logger: createLogger('test'),
      blockMs: 200,
      handler: async (event) => {
        await h.service.handleRegistrationEvent(event);
      },
    });
    try {
      let found = 0;
      for (let i = 0; i < 60 && found === 0; i += 1) {
        await sleep(100);
        const res = await h.pool.query('SELECT needs_ground_floor FROM applicants WHERE id = $1', [
          registered.applicantId,
        ]);
        found = res.rowCount ?? 0;
        if (found > 0) {
          expect(res.rows[0].needs_ground_floor).toBe(true);
        }
      }
      expect(found).toBe(1);
    } finally {
      await consumer.stop();
      await redis.del(stream);
    }
  });
});

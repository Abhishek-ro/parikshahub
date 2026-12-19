import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { signToken, type Role } from '../../src/common/auth.js';
import type { Clock } from '../../src/common/clock.js';
import { createPool, type Pool } from '../../src/common/db.js';
import { buildEnvelope } from '../../src/common/events.js';
import { createLogger } from '../../src/common/logger.js';
import type { ObjectStore } from '../../src/common/objectStore.js';
import { createCardQueues, loadCardConfig, type CardConfig, type CardService } from '../../src/services/allocation/cards.js';
import { createAllocation } from '../../src/services/allocation/index.js';
import { loadConfig } from '../../src/services/allocation/config.js';
import type { AllocationService } from '../../src/services/allocation/service.js';
import { allocationTestDbUrl } from '../setup/env.js';

export interface ApiResult {
  status: number;
  json: any;
}

export interface NewApplicant {
  id?: string;
  prefs?: [string, string, string];
  needsGroundFloor?: boolean;
  needsScribe?: boolean;
  appliedAt?: string;
}

export interface AllocationHarness {
  pool: Pool;
  service: AllocationService;
  cards: CardService;
  cardConfig: CardConfig;
  store: ObjectStore;
  queuePrefix: string;
  url: string;
  jwtSecret: string;
  resetState(): Promise<void>;
  api(method: string, path: string, opts?: { token?: string; body?: unknown }): Promise<ApiResult>;
  tokenFor(sub: string, role: Role): string;
  adminToken(): string;
  addApplicant(input?: NewApplicant): Promise<string>;
  addCentre(id: string, district: string, slots: { shift: number; seats: number; groundFloorSeats?: number; scribeSeats?: number }[]): Promise<void>;
  events(type: string): Promise<{ aggregate_id: string; payload: any }[]>;
  seats(): Promise<Map<string, { slotId: number; prefRank: number }>>;
  close(): Promise<void>;
}

export interface HarnessOptions {
  store: ObjectStore;
  cardConfig?: Partial<CardConfig>;
}

export async function startAllocationHarness(options: HarnessOptions): Promise<AllocationHarness> {
  const config = loadConfig();
  const queuePrefix = `test-${randomUUID()}`;
  const cardConfig: CardConfig = {
    ...loadCardConfig(),
    queuePrefix,
    chunkSize: 100,
    lockDurationMs: 2000,
    stalledIntervalMs: 1000,
    requeueAfterMs: 0,
    ...options.cardConfig,
  };
  const queues = createCardQueues(cardConfig);
  const pool = createPool(allocationTestDbUrl(), 20);
  const clock: Clock = { now: () => new Date() };
  const logger = createLogger('test');
  const { app, service, cards } = createAllocation({
    pool,
    clock,
    logger,
    config,
    store: options.store,
    cardConfig,
    queues,
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  let counter = 0;

  async function request(method: string, path: string, token?: string, body?: unknown): Promise<ApiResult> {
    const res = await fetch(`${url}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = text;
    }
    return { status: res.status, json };
  }

  const harness: AllocationHarness = {
    pool,
    service,
    cards,
    cardConfig,
    store: options.store,
    queuePrefix,
    url,
    jwtSecret: config.jwtSecret,
    async resetState() {
      counter = 0;
      await pool.query(
        'TRUNCATE attendance_records, admit_cards, roll_numbers, unallocated, seat_assignments, allocation_runs, slots, centres, applicants, outbox, inbox CASCADE',
      );
    },
    api: (method, path, opts = {}) => request(method, path, opts.token, opts.body),
    tokenFor: (sub, role) => signToken({ sub, role }, config.jwtSecret),
    adminToken: () => signToken({ sub: 'admin-1', role: 'admin' }, config.jwtSecret),
    async addApplicant(input = {}) {
      counter += 1;
      const id = input.id ?? randomUUID();
      const event = buildEnvelope(
        'registration',
        {
          type: 'ApplicationCompleted',
          aggregateId: id,
          payload: {
            applicantId: id,
            fullName: `Candidate ${counter}`,
            dateOfBirth: '2001-01-01',
            districtPreferences: input.prefs ?? ['A', 'B', 'C'],
            needsGroundFloor: input.needsGroundFloor ?? false,
            needsScribe: input.needsScribe ?? false,
            appliedAt: input.appliedAt ?? new Date(Date.UTC(2026, 11, 1, 0, 0, counter)).toISOString(),
            feeStatus: 'PAID',
          },
        },
        new Date(),
      );
      await service.handleRegistrationEvent(event);
      return id;
    },
    async addCentre(id, district, slots) {
      await service.upsertCentre(id, {
        name: `Centre ${id}`,
        district,
        slots: slots.map((s) => ({
          shift: s.shift,
          seats: s.seats,
          groundFloorSeats: s.groundFloorSeats ?? 0,
          scribeSeats: s.scribeSeats ?? 0,
        })),
      });
    },
    async events(type) {
      const res = await pool.query(
        `SELECT aggregate_id, payload FROM outbox WHERE type = $1 ORDER BY id`,
        [type],
      );
      return res.rows;
    },
    async seats() {
      const res = await pool.query(`SELECT applicant_id, slot_id, pref_rank FROM seat_assignments`);
      return new Map(
        res.rows.map((r) => [r.applicant_id as string, { slotId: r.slot_id as number, prefRank: r.pref_rank as number }]),
      );
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await queues.bulk.obliterate({ force: true }).catch(() => undefined);
      await queues.urgent.obliterate({ force: true }).catch(() => undefined);
      await queues.close();
      await pool.end();
    },
  };
  return harness;
}

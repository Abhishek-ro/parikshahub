import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { signToken, type Role } from '../../src/common/auth.js';
import type { Clock } from '../../src/common/clock.js';
import { createPool, type Pool } from '../../src/common/db.js';
import { buildEnvelope } from '../../src/common/events.js';
import { createLogger } from '../../src/common/logger.js';
import type { ObjectStore } from '../../src/common/objectStore.js';
import {
  loadConfig,
  loadMarkConfig,
  loadScanConfig,
  type MarkConfig,
  type ScanConfig,
} from '../../src/services/scoring/config.js';
import { createScoring } from '../../src/services/scoring/index.js';
import type { MarkService } from '../../src/services/scoring/marking.js';
import type { ObjectionService } from '../../src/services/scoring/objections.js';
import { createScanQueue, type ScanService } from '../../src/services/scoring/scan.js';
import { HubClient } from '../../src/simulators/hub.js';
import { scoringTestDbUrl } from '../setup/env.js';

export interface ApiResult {
  status: number;
  json: any;
}

export interface ScoringHarness {
  pool: Pool;
  scan: ScanService;
  marks: MarkService;
  objections: ObjectionService;
  scanConfig: ScanConfig;
  markConfig: MarkConfig;
  store: ObjectStore;
  queuePrefix: string;
  url: string;
  jwtSecret: string;
  resetState(): Promise<void>;
  api(method: string, path: string, opts?: { token?: string; body?: unknown }): Promise<ApiResult>;
  tokenFor(sub: string, role: Role): string;
  adminToken(): string;
  hub(hubId: string): HubClient;
  addCandidate(rollNo: string, shift: number, version?: number, applicantId?: string): Promise<string>;
  markAttendance(rollNo: string, status: 'PRESENT' | 'ABSENT', times?: number): Promise<boolean[]>;
  events(type: string): Promise<{ aggregate_id: string; payload: any }[]>;
  clearQueue(): Promise<void>;
  close(): Promise<void>;
}

export interface HarnessOptions {
  store: ObjectStore;
  scanConfig?: Partial<ScanConfig>;
  markConfig?: Partial<MarkConfig>;
}

export function rollOf(n: number): string {
  return `PH26${String(n).padStart(7, '0')}`;
}

export async function startScoringHarness(options: HarnessOptions): Promise<ScoringHarness> {
  const config = loadConfig();
  const queuePrefix = `test-${randomUUID()}`;
  const scanConfig: ScanConfig = {
    ...loadScanConfig(),
    queuePrefix,
    backoffMs: 20,
    lockDurationMs: 2000,
    stalledIntervalMs: 1000,
    requeueAfterMs: 0,
    ...options.scanConfig,
  };
  const markConfig: MarkConfig = {
    ...loadMarkConfig(),
    batchSize: 50,
    pollMs: 30,
    runPollMs: 50,
    ...options.markConfig,
  };
  const queue = createScanQueue(scanConfig);
  const pool = createPool(scoringTestDbUrl(), 20);
  const clock: Clock = { now: () => new Date() };
  const logger = createLogger('test');
  const { app, scan, marks, objections } = createScoring({
    pool,
    clock,
    logger,
    config,
    store: options.store,
    scanConfig,
    markConfig,
    queue,
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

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

  return {
    pool,
    scan,
    marks,
    objections,
    scanConfig,
    markConfig,
    store: options.store,
    queuePrefix,
    url,
    jwtSecret: config.jwtSecret,
    async resetState() {
      await pool.query(
        'TRUNCATE objections, normalised_scores, shift_stats, normalisation_versions, revision_runs, score_failures, score_changes, scores, answer_keys, key_shifts, key_versions, review_items, sheet_duplicates, sheets, scan_batches, candidates, attendance, outbox, inbox CASCADE',
      );
    },
    api: (method, path, opts = {}) => request(method, path, opts.token, opts.body),
    tokenFor: (sub, role) => signToken({ sub, role }, config.jwtSecret),
    adminToken: () => signToken({ sub: 'admin-1', role: 'admin' }, config.jwtSecret),
    hub: (hubId) =>
      new HubClient({ baseUrl: url, hubId, token: signToken({ sub: hubId, role: 'hub' }, config.jwtSecret) }),
    async markAttendance(rollNo, status, times = 1) {
      const envelope = buildEnvelope(
        'allocation',
        {
          type: 'AttendanceRecorded',
          aggregateId: rollNo,
          payload: { recordId: randomUUID(), rollNo, centreId: 'c1', late: false, flag: null, status },
        },
        new Date(),
      );
      const out: boolean[] = [];
      for (let i = 0; i < times; i += 1) {
        out.push(await scan.handleAllocationEvent(envelope));
      }
      return out;
    },
    async addCandidate(rollNo, shift, version = 1, applicantId = randomUUID()) {
      await scan.handleAllocationEvent(
        buildEnvelope(
          'allocation',
          {
            type: 'AdmitCardIssued',
            aggregateId: applicantId,
            payload: { applicantId, version, rollNo, centreId: 'c1', centreName: 'Centre', district: 'A', shift, reason: 'INITIAL' },
          },
          new Date(),
        ),
      );
      return applicantId;
    },
    async events(type) {
      const res = await pool.query(`SELECT aggregate_id, payload FROM outbox WHERE type = $1 ORDER BY id`, [type]);
      return res.rows;
    },
    async clearQueue() {
      await queue.queue.obliterate({ force: true }).catch(() => undefined);
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await queue.queue.obliterate({ force: true }).catch(() => undefined);
      await queue.close();
      await pool.end();
    },
  };
}

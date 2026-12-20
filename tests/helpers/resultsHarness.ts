import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { signToken, type Role } from '../../src/common/auth.js';
import type { Clock } from '../../src/common/clock.js';
import { createPool, type Pool } from '../../src/common/db.js';
import { buildEnvelope } from '../../src/common/events.js';
import { createLogger } from '../../src/common/logger.js';
import type { Redis } from 'ioredis';
import { loadConfig, type ResultsConfig } from '../../src/services/results/config.js';
import { createResults } from '../../src/services/results/index.js';
import type { ResultsService } from '../../src/services/results/service.js';
import { resultsTestDbUrl } from '../setup/env.js';

export interface ApiResult {
  status: number;
  json: any;
  retryAfter: string | null;
}

export class TestClock implements Clock {
  private frozenAt: number | null = null;

  now(): Date {
    return new Date(this.frozenAt ?? Date.now());
  }

  set(target: Date): void {
    this.frozenAt = target.getTime();
  }

  advance(ms: number): void {
    this.frozenAt = (this.frozenAt ?? Date.now()) + ms;
  }

  release(): void {
    this.frozenAt = null;
  }
}

export interface Cand {
  n: number;
  shift: number;
  quarters: number;
  wrong: number;
  normalised: string;
  dob: string;
  applicantId?: string;
}

export interface ResultsHarness {
  pool: Pool;
  service: ResultsService;
  clock: TestClock;
  url: string;
  jwtSecret: string;
  resetState(): Promise<void>;
  api(method: string, path: string, opts?: { token?: string; body?: unknown }): Promise<ApiResult>;
  tokenFor(sub: string, role: Role): string;
  adminToken(): string;
  applicantOf(cand: Cand): string;
  applicantEvent(cand: Cand): Promise<boolean>;
  scoredEvent(cand: Cand, norm: number, keyVersion?: number, changes?: unknown[]): Promise<boolean>;
  normalisationEvent(norm: number, candidates: number): Promise<boolean>;
  keyPublishedEvent(version: number, runId: string): Promise<boolean>;
  keyAppliedEvent(runId: string, keyVersion: number, norm: number, kind?: string): Promise<boolean>;
  loadNormalisation(cands: Cand[], norm: number, keyVersion?: number): Promise<void>;
  events(type: string): Promise<{ aggregate_id: string; payload: any }[]>;
  close(): Promise<void>;
}

export function rollOf(n: number): string {
  return `PH26${String(n).padStart(7, '0')}`;
}

export async function startResultsHarness(opts: { redis?: Redis; config?: Partial<ResultsConfig> } = {}): Promise<ResultsHarness> {
  const config = { ...loadConfig(), ...(opts.config ?? {}) };
  const pool = createPool(resultsTestDbUrl(), 20);
  const clock = new TestClock();
  const logger = createLogger('test');
  const { app, service } = createResults({ pool, clock, logger, config, redis: opts.redis });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const ids = new Map<number, string>();

  function applicantOf(cand: Cand): string {
    if (cand.applicantId) {
      return cand.applicantId;
    }
    let id = ids.get(cand.n);
    if (!id) {
      id = randomUUID();
      ids.set(cand.n, id);
    }
    return id;
  }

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
    return { status: res.status, json, retryAfter: res.headers.get('retry-after') };
  }

  const scoring = (type: string, aggregateId: string, payload: Record<string, unknown>) =>
    service.handleScoringEvent(buildEnvelope('scoring', { type, aggregateId, payload }, new Date()));

  const applicantEvent = (cand: Cand) => {
    const applicantId = applicantOf(cand);
    return service.handleRegistrationEvent(
      buildEnvelope(
        'registration',
        { type: 'ApplicationCompleted', aggregateId: applicantId, payload: { applicantId, dateOfBirth: cand.dob, fullName: 'x' } },
        new Date(),
      ),
    );
  };

  const scoredEvent = (cand: Cand, norm: number, keyVersion = 1, changes: unknown[] = []) =>
    scoring('CandidateScored', rollOf(cand.n), {
      rollNo: rollOf(cand.n),
      applicantId: applicantOf(cand),
      shift: cand.shift,
      sheetId: randomUUID(),
      keyVersion,
      normalisationVersion: norm,
      rawQuarters: cand.quarters,
      wrongAnswers: cand.wrong,
      normalisedMarks: cand.normalised,
      changes,
    });

  const normalisationEvent = (norm: number, candidates: number) =>
    scoring('NormalisationCompleted', String(norm), {
      version: norm,
      formula: 'zscore-population-v1',
      candidates,
      keyVersions: { '1': 1 },
    });

  return {
    pool,
    service,
    clock,
    url,
    jwtSecret: config.jwtSecret,
    async resetState() {
      await pool.query(
        'TRUNCATE results, result_revisions, staged_scores, norm_versions, revision_runs, applicants, outbox, inbox CASCADE',
      );
      clock.release();
    },
    api: (method, path, opts = {}) => request(method, path, opts.token, opts.body),
    tokenFor: (sub, role) => signToken({ sub, role }, config.jwtSecret),
    adminToken: () => signToken({ sub: 'admin-1', role: 'admin' }, config.jwtSecret),
    applicantOf,
    applicantEvent,
    scoredEvent,
    normalisationEvent,
    keyPublishedEvent(version, runId) {
      return scoring('KeyVersionPublished', String(version), { version, kind: 'INITIAL', runId });
    },
    keyAppliedEvent(runId, keyVersion, norm, kind = 'KEY_REVISION') {
      return scoring('KeyRevisionApplied', String(keyVersion), { runId, kind, keyVersion, normalisationVersion: norm });
    },
    async loadNormalisation(cands, norm, keyVersion = 1) {
      for (const c of cands) {
        await applicantEvent(c);
        await scoredEvent(c, norm, keyVersion);
      }
      await normalisationEvent(norm, cands.length);
    },
    async events(type) {
      const res = await pool.query(`SELECT aggregate_id, payload FROM outbox WHERE type = $1 ORDER BY id`, [type]);
      return res.rows;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await pool.end();
    },
  };
}

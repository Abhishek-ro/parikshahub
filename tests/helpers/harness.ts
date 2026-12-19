import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createPool, type Pool } from '../../src/common/db.js';
import { createLogger } from '../../src/common/logger.js';
import { signToken, type Role } from '../../src/common/auth.js';
import { sign } from '../../src/common/signing.js';
import type { Clock } from '../../src/common/clock.js';
import { createGatewaySim } from '../../src/simulators/gateway.js';
import { loadConfig, type RegistrationConfig } from '../../src/services/registration/config.js';
import { httpGatewayClient } from '../../src/services/registration/gateway.js';
import { createRegistration } from '../../src/services/registration/index.js';
import type { PaymentService } from '../../src/services/registration/payments.js';
import type { RefundService } from '../../src/services/registration/refunds.js';
import { testDbUrl } from '../setup/env.js';

export interface ApiResult<T = any> {
  status: number;
  json: T;
}

export interface Harness {
  pool: Pool;
  config: RegistrationConfig;
  payments: PaymentService;
  refunds: RefundService;
  regUrl: string;
  gwUrl: string;
  secret: string;
  advanceClock(ms: number): void;
  resetState(): Promise<void>;
  api(method: string, path: string, opts?: { token?: string; body?: unknown }): Promise<ApiResult>;
  gw(method: string, path: string, body?: unknown): Promise<ApiResult>;
  register(overrides?: Record<string, unknown>): Promise<{ applicantId: string; token: string }>;
  tokenFor(sub: string, role: Role): string;
  signedCallback(body: object): Promise<ApiResult>;
  events(type: string, aggregateId?: string): Promise<{ type: string; aggregate_id: string }[]>;
  close(): Promise<void>;
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
}

export async function startHarness(overrides: Partial<RegistrationConfig> = {}): Promise<Harness> {
  const secret = 'test-gateway-secret';
  const sim = createGatewaySim(secret);
  const gwServer = sim.app.listen(0, '127.0.0.1');
  const gwPort = await listen(gwServer).catch(() => (gwServer.address() as AddressInfo).port);
  const gwUrl = `http://127.0.0.1:${gwPort}`;

  const config: RegistrationConfig = {
    ...loadConfig(),
    gatewayUrl: gwUrl,
    gatewaySecret: secret,
    gatewayTimeoutMs: 300,
    sweepMinAgeMs: 0,
    notFoundGraceMs: 60_000,
    ...overrides,
  };

  let offsetMs = 0;
  const clock: Clock = { now: () => new Date(Date.now() + offsetMs) };
  const pool = createPool(testDbUrl(), 20);
  const logger = createLogger('test');
  const gateway = httpGatewayClient(gwUrl, config.gatewayTimeoutMs);
  const { app, payments, refunds } = createRegistration({ pool, clock, gateway, config, logger });
  const regServer = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => regServer.once('listening', () => resolve()));
  const regPort = (regServer.address() as AddressInfo).port;
  const regUrl = `http://127.0.0.1:${regPort}`;
  config.publicBaseUrl = regUrl;

  async function request(
    base: string,
    method: string,
    path: string,
    token?: string,
    body?: unknown,
  ): Promise<ApiResult> {
    const res = await fetch(`${base}${path}`, {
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

  const harness: Harness = {
    pool,
    config,
    payments,
    refunds,
    regUrl,
    gwUrl,
    secret,
    advanceClock(ms) {
      offsetMs += ms;
    },
    async resetState() {
      offsetMs = 0;
      await pool.query('TRUNCATE gateway_events, refunds, objections, payments, applicants, outbox, inbox CASCADE');
      await request(gwUrl, 'POST', '/control/reset');
    },
    api: (method, path, opts = {}) => request(regUrl, method, path, opts.token, opts.body),
    gw: (method, path, body) => request(gwUrl, method, path, undefined, body),
    tokenFor: (sub, role) => signToken({ sub, role }, config.jwtSecret),
    async register(extra = {}) {
      const res = await request(regUrl, 'POST', '/applicants', undefined, {
        fullName: 'Test Candidate',
        dateOfBirth: '2001-05-17',
        districtPreferences: ['Ranchi', 'Bokaro', 'Dhanbad'],
        ...extra,
      });
      if (res.status !== 201) {
        throw new Error(`register failed: ${res.status} ${JSON.stringify(res.json)}`);
      }
      return { applicantId: res.json.applicantId, token: res.json.token };
    },
    async signedCallback(body) {
      const raw = JSON.stringify(body);
      const res = await fetch(`${regUrl}/gateway/callback`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-gateway-signature': sign(secret, raw) },
        body: raw,
      });
      return { status: res.status, json: await res.json() };
    },
    async events(type, aggregateId) {
      const res = await pool.query(
        `SELECT type, aggregate_id FROM outbox WHERE type = $1 AND ($2::text IS NULL OR aggregate_id = $2)
         ORDER BY id`,
        [type, aggregateId ?? null],
      );
      return res.rows;
    },
    async close() {
      regServer.closeAllConnections();
      gwServer.closeAllConnections();
      await new Promise<void>((resolve) => regServer.close(() => resolve()));
      await new Promise<void>((resolve) => gwServer.close(() => resolve()));
      await pool.end();
    },
  };
  return harness;
}

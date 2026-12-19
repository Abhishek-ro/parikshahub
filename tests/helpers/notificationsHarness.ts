import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { signToken, type Role } from '../../src/common/auth.js';
import type { Clock } from '../../src/common/clock.js';
import { createPool, type Pool } from '../../src/common/db.js';
import { buildEnvelope } from '../../src/common/events.js';
import { createLogger } from '../../src/common/logger.js';
import { sign, verifySignature } from '../../src/common/signing.js';
import { sleep } from '../../src/common/util.js';
import { loadConfig, type NotificationsConfig } from '../../src/services/notifications/config.js';
import { createNotifications } from '../../src/services/notifications/index.js';
import type { NotificationsService } from '../../src/services/notifications/service.js';
import type { Channel, SendOutcome, VendorClient } from '../../src/services/notifications/vendor.js';
import { notificationsTestDbUrl } from '../setup/env.js';

export interface ApiResult {
  status: number;
  json: any;
}

export interface SendCall {
  channel: Channel;
  to: string;
  text: string;
  clientRef: string;
  n: number;
}

export class FakeVendor implements VendorClient {
  calls: SendCall[] = [];
  lookups: { channel: Channel; clientRef: string }[] = [];
  accepted = new Map<string, string>();
  lookupDown = false;
  behave: (call: SendCall) => Promise<SendOutcome> | SendOutcome = () => ({ kind: 'accepted', messageId: null });
  private counter = 0;

  async send(channel: Channel, input: { to: string; text: string; clientRef: string }): Promise<SendOutcome> {
    const call: SendCall = { channel, ...input, n: this.calls.length + 1 };
    this.calls.push(call);
    const outcome = await this.behave(call);
    if (outcome.kind === 'accepted') {
      this.counter += 1;
      const id = outcome.messageId ?? `fake-${this.counter}`;
      this.accepted.set(`${channel}:${input.clientRef}`, id);
      return { kind: 'accepted', messageId: id };
    }
    return outcome;
  }

  async lookup(channel: Channel, clientRef: string) {
    this.lookups.push({ channel, clientRef });
    if (this.lookupDown) {
      return null;
    }
    const id = this.accepted.get(`${channel}:${clientRef}`);
    return id ? { found: true, messageId: id } : { found: false, messageId: null };
  }

  acceptedCount(channel: Channel, clientRef: string): number {
    return this.calls.filter((c) => c.channel === channel && c.clientRef === clientRef && this.accepted.has(`${channel}:${c.clientRef}`)).length;
  }

  reset(): void {
    this.calls = [];
    this.lookups = [];
    this.accepted = new Map();
    this.lookupDown = false;
    this.behave = () => ({ kind: 'accepted', messageId: null });
  }
}

export interface DepartmentStub {
  url: string;
  mode: 'ok' | 'down' | 'reject' | 'lose_first';
  received: { key: string; revision: number }[];
  requests: { key: string; revision: number }[];
  badSignatures: number;
  reset(): void;
  close(): Promise<void>;
}

export async function startDepartmentStub(secret: string): Promise<DepartmentStub> {
  const app = express();
  const stub: DepartmentStub = {
    url: '',
    mode: 'ok',
    received: [],
    requests: [],
    badSignatures: 0,
    reset() {
      stub.mode = 'ok';
      stub.received = [];
      stub.requests = [];
      stub.badSignatures = 0;
    },
    close: async () => undefined,
  };
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        (req as express.Request).rawBody = buf;
      },
    }),
  );
  app.post('/hook/:id', (req, res) => {
    if (!verifySignature(secret, req.rawBody ?? Buffer.from(''), req.header('x-signature'))) {
      stub.badSignatures += 1;
      res.status(401).json({ error: 'bad signature' });
      return;
    }
    const key = req.header('idempotency-key') ?? '';
    const revision = Number(req.body?.revision);
    stub.requests.push({ key, revision });
    if (stub.mode === 'down') {
      res.status(503).json({ error: 'down' });
      return;
    }
    if (stub.mode === 'reject') {
      res.status(400).json({ error: 'refused' });
      return;
    }
    const first = !stub.received.some((r) => r.key === key);
    if (first) {
      stub.received.push({ key, revision });
    }
    if (stub.mode === 'lose_first' && first) {
      req.socket.destroy();
      return;
    }
    res.json({ ok: true });
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  stub.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
  stub.close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return stub;
}

class TestClock implements Clock {
  now(): Date {
    return new Date();
  }
}

export interface NotificationsHarness {
  pool: Pool;
  service: NotificationsService;
  vendor: FakeVendor;
  config: NotificationsConfig;
  url: string;
  resetState(): Promise<void>;
  api(method: string, path: string, opts?: { token?: string; body?: unknown }): Promise<ApiResult>;
  adminToken(): string;
  tokenFor(sub: string, role: Role): string;
  applicant(opts?: { phone?: string | null; name?: string }): Promise<string>;
  card(applicantId: string, opts?: { version?: number; rollNo?: string }): Promise<string>;
  refund(applicantId: string, objectionId?: string): Promise<void>;
  published(revision: number, extra?: Record<string, unknown>): Promise<boolean>;
  receipt(channel: 'sms' | 'whatsapp', clientRef: string, status: 'DELIVERED' | 'FAILED', opts?: { messageId?: string; signWith?: string }): Promise<ApiResult>;
  rows(applicantId: string): Promise<any[]>;
  row(id: string): Promise<any>;
  drain(opts?: { maxMs?: number }): Promise<void>;
  events(type: string): Promise<{ aggregate_id: string; payload: any }[]>;
  close(): Promise<void>;
}

export async function startNotificationsHarness(overrides: Partial<NotificationsConfig> = {}): Promise<NotificationsHarness> {
  const config: NotificationsConfig = {
    ...loadConfig(),
    smsPerSecond: 0,
    whatsappPerSecond: 0,
    backoffBaseMs: 1,
    senderBatch: 100,
    receiptTimeoutMs: 250,
    claimTimeoutMs: 250,
    maxAttempts: 4,
    deptBackoffBaseMs: 1,
    deptMaxAttempts: 4,
    deptTimeoutMs: 1500,
    ...overrides,
  };
  const pool = createPool(notificationsTestDbUrl(), 10);
  const vendor = new FakeVendor();
  const { app, service } = createNotifications({ pool, clock: new TestClock(), logger: createLogger('test'), config, vendor });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  async function request(method: string, path: string, token?: string, body?: unknown, extra: Record<string, string> = {}) {
    const res = await fetch(`${url}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...extra },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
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

  let rollCounter = 0;

  return {
    pool,
    service,
    vendor,
    config,
    url,
    async resetState() {
      await pool.query(
        'TRUNCATE notifications, contacts, departments, published_revisions, department_deliveries, outbox, inbox CASCADE',
      );
      vendor.reset();
    },
    api: (method, path, opts = {}) => request(method, path, opts.token, opts.body),
    adminToken: () => signToken({ sub: 'admin-1', role: 'admin' }, config.jwtSecret),
    tokenFor: (sub, role) => signToken({ sub, role }, config.jwtSecret),
    async applicant(opts = {}) {
      const applicantId = randomUUID();
      const phone = opts.phone === undefined ? '9876500000' : opts.phone;
      await service.handleRegistrationEvent(
        buildEnvelope(
          'registration',
          { type: 'ApplicationCompleted', aggregateId: applicantId, payload: { applicantId, fullName: opts.name ?? 'Test Person', phone } },
          new Date(),
        ),
      );
      return applicantId;
    },
    async card(applicantId, opts = {}) {
      rollCounter += 1;
      const rollNo = opts.rollNo ?? `PH26${String(rollCounter).padStart(7, '0')}`;
      await service.handleAllocationEvent(
        buildEnvelope(
          'allocation',
          {
            type: 'AdmitCardIssued',
            aggregateId: applicantId,
            payload: { applicantId, version: opts.version ?? 1, rollNo, centreName: 'Centre A', shift: 1, reason: 'first' },
          },
          new Date(),
        ),
      );
      return rollNo;
    },
    async refund(applicantId, objectionId = randomUUID()) {
      await service.handleRegistrationEvent(
        buildEnvelope(
          'registration',
          { type: 'RefundIssued', aggregateId: objectionId, payload: { applicantId, objectionId, refundId: randomUUID(), amountPaise: 25000 } },
          new Date(),
        ),
      );
    },
    published: (revision, extra = {}) =>
      service.handleResultsEvent(
        buildEnvelope(
          'results',
          {
            type: 'ResultsPublished',
            aggregateId: String(revision),
            payload: {
              revision,
              normalisationVersion: 1,
              candidates: 10,
              publishAt: new Date().toISOString(),
              reason: revision > 1 ? 'corrected key' : 'first publication',
              supersedes: revision > 1 ? revision - 1 : null,
              ...extra,
            },
          },
          new Date(),
        ),
      ),
    receipt(channel, clientRef, status, opts = {}) {
      const body = JSON.stringify({ messageId: opts.messageId ?? `m-${clientRef.slice(0, 6)}`, clientRef, status });
      return request('POST', `/callbacks/${channel}`, undefined, body, {
        'x-vendor-signature': sign(opts.signWith ?? config.vendorSecret, body),
      });
    },
    async rows(applicantId) {
      const res = await pool.query(`SELECT * FROM notifications WHERE applicant_id = $1 ORDER BY created_at, channel`, [applicantId]);
      return res.rows;
    },
    async row(id) {
      const res = await pool.query(`SELECT * FROM notifications WHERE id = $1`, [id]);
      return res.rows[0];
    },
    async drain(opts = {}) {
      const deadline = Date.now() + (opts.maxMs ?? 5000);
      for (;;) {
        await service.sendDue();
        const open = await pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM notifications WHERE status IN ('PENDING', 'SENDING')`,
        );
        if ((open.rows[0]?.n ?? 0) === 0 || Date.now() > deadline) {
          return;
        }
        await sleep(5);
      }
    },
    async events(type) {
      const res = await pool.query(`SELECT aggregate_id, payload FROM outbox WHERE type = $1 ORDER BY id`, [type]);
      return res.rows;
    },
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await pool.end();
    },
  };
}

import { randomUUID } from 'node:crypto';
import { Decimal } from 'decimal.js';
import { expect } from 'vitest';
import type { ObjectStore } from '../../src/common/objectStore.js';
import { Bus, seededRng, type Rng } from './bus.js';
import { startHarness, type Harness } from './harness.js';
import { rollOf, startResultsHarness, type ResultsHarness } from './resultsHarness.js';
import { startScoringHarness, type ScoringHarness } from './scoringHarness.js';

const D = Decimal.clone({ precision: 50, rounding: Decimal.ROUND_HALF_UP });
const DOBS = ['1998-03-14', '1999-07-01', '2000-11-23', '2001-05-17', '2002-02-02'];
const QUESTIONS = 10;
const OPTIONS = ['A', 'B', 'C', 'D'];

export interface App {
  id: string;
  token: string;
  dob: string;
  waiver: boolean;
  roll?: string;
  shift?: number;
  sheet?: boolean;
}

interface Op {
  name: string;
  weight: number;
  run: () => Promise<void>;
}

export class World {
  readonly rng: Rng;
  readonly apps: App[] = [];
  readonly trace: string[] = [];
  readonly serverErrors: string[] = [];
  reg!: Harness;
  sc!: ScoringHarness;
  res!: ResultsHarness;
  bus!: Bus;
  private batchId = '';
  private sheetNo = 0;
  private keyPublished = false;
  private rollCounter = 0;
  private readonly ops: Op[];

  private constructor(
    readonly seed: number,
    private readonly maxApplicants: number,
  ) {
    this.rng = seededRng(seed);
    this.ops = this.buildOps();
  }

  static async create(seed: number, store: ObjectStore, maxApplicants = 14): Promise<World> {
    const world = new World(seed, maxApplicants);
    world.reg = await startHarness();
    await world.reg.resetState();
    world.sc = await startScoringHarness({ store });
    await world.sc.resetState();
    world.res = await startResultsHarness();
    await world.res.resetState();
    world.res.clock.set(new Date('2026-12-20T10:00:00Z'));
    world.batchId = (
      await world.sc.pool.query(`INSERT INTO scan_batches (hub_id, batch_ref) VALUES ('hub-w', $1) RETURNING id`, [randomUUID()])
    ).rows[0].id;
    world.bus = new Bus(
      { registration: world.reg.pool, scoring: world.sc.pool },
      [
        { name: 'scoring<-registration', from: ['registration'], handle: (e) => world.sc.objections.handleRegistrationEvent(e) },
        { name: 'registration<-scoring', from: ['scoring'], handle: (e) => world.reg.refunds.handleScoringEvent(e) },
        { name: 'results<-scoring', from: ['scoring'], handle: (e) => world.res.service.handleScoringEvent(e) },
        { name: 'results<-registration', from: ['registration'], handle: (e) => world.res.service.handleRegistrationEvent(e) },
      ],
      world.rng,
    );
    return world;
  }

  async close(): Promise<void> {
    await this.sc.close().catch(() => undefined);
    await this.res.close().catch(() => undefined);
    await this.reg.close().catch(() => undefined);
  }

  pick<T>(items: T[]): T | undefined {
    return items.length === 0 ? undefined : items[Math.floor(this.rng() * items.length)];
  }

  chance(p: number): boolean {
    return this.rng() < p;
  }

  int(n: number): number {
    return Math.floor(this.rng() * n);
  }

  private note(status: number, where: string, json: unknown): void {
    if (status >= 500) {
      this.serverErrors.push(`${where} answered ${status}: ${JSON.stringify(json)}`);
    }
  }

  private async regApi(method: string, path: string, token?: string, body?: unknown) {
    const res = await this.reg.api(method, path, { token, body });
    this.note(res.status, `registration ${method} ${path}`, res.json);
    return res;
  }

  private async scApi(method: string, path: string, token?: string, body?: unknown) {
    const res = await this.sc.api(method, path, { token, body });
    this.note(res.status, `scoring ${method} ${path}`, res.json);
    return res;
  }

  private async resApi(method: string, path: string, token?: string, body?: unknown) {
    const res = await this.res.api(method, path, { token, body });
    this.note(res.status, `results ${method} ${path}`, res.json);
    return res;
  }

  private async gwStatus(paymentId: string): Promise<string> {
    const res = await this.reg.gw('GET', `/payments/by-reference/${paymentId}`);
    return res.status === 404 ? 'NONE' : res.json.status;
  }

  private app(id: string): App | undefined {
    return this.apps.find((a) => a.id === id);
  }

  private buildOps(): Op[] {
    const ops: Op[] = [
      { name: 'register', weight: 6, run: () => this.register() },
      { name: 'startFee', weight: 7, run: () => this.startFee() },
      { name: 'gatewayPay', weight: 9, run: () => this.gatewayPay() },
      { name: 'sweepPayments', weight: 5, run: async () => void (await this.reg.payments.sweepOnce()) },
      { name: 'advanceClock', weight: 3, run: async () => this.reg.advanceClock(this.pick([5000, 30000, 120000, 700000]) as number) },
      { name: 'gatewayFaults', weight: 5, run: () => this.gatewayFaults() },
      { name: 'flushLate', weight: 3, run: async () => void (await this.reg.gw('POST', '/control/flush-late')) },
      { name: 'resolveDispute', weight: 3, run: () => this.resolveOneDispute() },
      { name: 'issueCard', weight: 6, run: () => this.issueCard() },
      { name: 'scanSheet', weight: 7, run: () => this.scanSheet() },
      { name: 'publishKey', weight: 2, run: () => this.publishKey() },
      { name: 'reviseKey', weight: 3, run: () => this.reviseKey() },
      { name: 'scoreStep', weight: 7, run: () => this.scoreStep() },
      { name: 'raiseObjection', weight: 6, run: () => this.raiseObjection() },
      { name: 'payObjectionFee', weight: 6, run: () => this.payObjectionFee() },
      { name: 'rule', weight: 6, run: () => this.rule() },
      { name: 'ruleAgain', weight: 3, run: () => this.ruleAgain() },
      { name: 'sweepRefunds', weight: 8, run: () => this.sweepRefunds() },
      { name: 'settleRefunds', weight: 3, run: async () => void (await this.reg.gw('POST', '/control/settle-refunds')) },
      { name: 'pump', weight: 14, run: () => this.pump() },
      { name: 'stageResults', weight: 2, run: () => this.stageResults() },
      { name: 'advanceResultsClock', weight: 3, run: async () => this.res.clock.advance(this.pick([10000, 60000, 300000]) as number) },
      { name: 'announce', weight: 2, run: async () => void (await this.res.service.announceDue()) },
      { name: 'lookup', weight: 5, run: () => this.lookup() },
    ];
    return ops;
  }

  async step(index: number): Promise<void> {
    const total = this.ops.reduce((n, op) => n + op.weight, 0);
    let roll = this.rng() * total;
    let chosen = this.ops[0] as Op;
    for (const op of this.ops) {
      roll -= op.weight;
      if (roll <= 0) {
        chosen = op;
        break;
      }
    }
    this.trace.push(`${index}:${chosen.name}`);
    await chosen.run();
    if (index % 15 === 14) {
      await this.auditsDuringRun();
    }
  }

  private async register(): Promise<void> {
    if (this.apps.length >= this.maxApplicants) {
      return;
    }
    const dob = this.pick(DOBS) as string;
    const waiver = this.chance(0.35);
    const made = await this.reg.register({ dateOfBirth: dob, waiverEligible: waiver });
    this.apps.push({ id: made.applicantId, token: made.token, dob, waiver });
  }

  private async startFee(): Promise<void> {
    const app = this.pick(this.apps);
    if (app) {
      await this.regApi('POST', `/applicants/${app.id}/fee-payment`, app.token);
    }
  }

  private async gatewayPay(): Promise<void> {
    const pending = await this.reg.pool.query(`SELECT id FROM payments WHERE status = 'PENDING'`);
    const row = this.pick(pending.rows);
    if (!row) {
      return;
    }
    if ((await this.gwStatus(row.id)) !== 'PENDING') {
      return;
    }
    await this.reg.gw('POST', `/control/pay/${row.id}`, { outcome: this.chance(0.82) ? 'SUCCEEDED' : 'FAILED' });
  }

  private async gatewayFaults(): Promise<void> {
    await this.reg.gw('POST', '/control/faults', {
      callbackCopies: 1 + this.int(3),
      lateCallbackCopies: this.int(3),
      dropCallbacks: this.chance(0.2),
      queryMode: this.pick(['truth', 'truth', 'pending', 'unavailable']),
      holdCreateMs: this.chance(0.1) ? 400 : 0,
      holdRefundMs: this.chance(0.1) ? 400 : 0,
      refundMode: this.pick(['instant', 'instant', 'pending']),
    });
  }

  private async resolveOneDispute(): Promise<void> {
    const disputed = await this.reg.pool.query(`SELECT id FROM payments WHERE status = 'DISPUTED'`);
    const row = this.pick(disputed.rows);
    if (row) {
      await this.resolveDispute(row.id);
    }
  }

  private async resolveDispute(paymentId: string): Promise<void> {
    const truth = await this.gwStatus(paymentId);
    await this.regApi('POST', `/admin/payments/${paymentId}/resolve-dispute`, this.reg.tokenFor('admin-1', 'admin'), {
      outcome: truth === 'SUCCEEDED' ? 'SUCCEEDED' : 'FAILED',
    });
  }

  private async issueCard(): Promise<void> {
    const complete = await this.reg.pool.query(`SELECT id FROM applicants WHERE status = 'COMPLETE'`);
    const candidates = complete.rows.filter((r) => !this.app(r.id)?.roll);
    const row = this.pick(candidates);
    const app = row ? this.app(row.id) : undefined;
    if (!app) {
      return;
    }
    this.rollCounter += 1;
    app.roll = rollOf(this.rollCounter);
    app.shift = 1 + this.int(3);
    await this.sc.addCandidate(app.roll, app.shift, 1, app.id);
  }

  private randomAnswers(): (string | null)[] {
    return Array.from({ length: QUESTIONS }, () => (this.chance(0.15) ? null : (this.pick(OPTIONS) as string)));
  }

  private async scanSheet(): Promise<void> {
    const app = this.pick(this.apps.filter((a) => a.roll && !a.sheet));
    if (!app) {
      return;
    }
    await this.insertSheet(app);
  }

  private async insertSheet(app: App): Promise<void> {
    this.sheetNo += 1;
    await this.sc.pool.query(
      `INSERT INTO sheets (batch_id, sheet_no, content_hash, object_key, byte_size, status, roll_no, shift, answers, read_at)
       VALUES ($1, $2, $3, 'k', 1, 'READ', $4, $5, $6::jsonb, now())`,
      [this.batchId, this.sheetNo, randomUUID(), app.roll, app.shift, JSON.stringify(this.randomAnswers())],
    );
    app.sheet = true;
  }

  private async publishKey(): Promise<void> {
    if (this.keyPublished) {
      return;
    }
    const res = await this.scApi('POST', '/admin/keys/initial', this.sc.adminToken(), {
      reason: 'official key',
      shifts: [1, 2, 3].map((shift) => ({
        shift,
        answers: Array.from({ length: QUESTIONS }, () => this.pick(OPTIONS) as string),
      })),
    });
    this.keyPublished = res.status === 201;
  }

  private async reviseKey(): Promise<void> {
    if (!this.keyPublished) {
      return;
    }
    const used = new Set<string>();
    const changes: Record<string, unknown>[] = [];
    for (let i = 0; i < 1 + this.int(3); i += 1) {
      const shift = 1 + this.int(3);
      const question = 1 + this.int(QUESTIONS);
      if (used.has(`${shift}:${question}`)) {
        continue;
      }
      used.add(`${shift}:${question}`);
      changes.push(this.chance(0.3) ? { shift, question, dropped: true } : { shift, question, answer: this.pick(OPTIONS) });
    }
    await this.scApi('POST', '/admin/keys/revisions', this.sc.adminToken(), { reason: 'random key revision', changes });
  }

  private async scoreStep(): Promise<void> {
    const which = this.int(3);
    if (which === 0) {
      await this.sc.marks.scoreBatch();
    } else if (which === 1) {
      await this.sc.marks.scoreAll();
    } else {
      await this.sc.marks.advanceRuns();
    }
  }

  private async raiseObjection(): Promise<void> {
    const app = this.pick(this.apps.filter((a) => a.roll));
    if (!app) {
      return;
    }
    await this.scApi('POST', '/objections', this.sc.tokenFor(app.id, 'candidate'), {
      questionNo: 1 + this.int(QUESTIONS),
      reason: 'random objection about the key',
    });
  }

  private async payObjectionFee(): Promise<void> {
    const open = await this.reg.pool.query(`SELECT id, applicant_id FROM objections WHERE status = 'RAISED'`);
    const row = this.pick(open.rows);
    const app = row ? this.app(row.applicant_id) : undefined;
    if (row && app) {
      await this.regApi('POST', `/objections/${row.id}/fee-payment`, app.token);
    }
  }

  private async rule(): Promise<void> {
    const paid = await this.sc.pool.query(`SELECT id FROM objections WHERE status = 'PAID'`);
    const row = this.pick(paid.rows);
    if (!row) {
      return;
    }
    await this.ruleOne(row.id);
  }

  private async ruleOne(id: string): Promise<void> {
    const decision = this.chance(0.6) ? 'UPHOLD' : 'REJECT';
    const versions = await this.sc.pool.query('SELECT version FROM key_versions');
    const link = decision === 'UPHOLD' && this.chance(0.4) ? this.pick(versions.rows)?.version : undefined;
    const res = await this.scApi('POST', `/admin/objections/${id}/ruling`, this.sc.tokenFor('reviewer-1', 'reviewer'), {
      decision,
      note: 'random ruling',
      ...(link === undefined ? {} : { keyVersion: link }),
    });
    expect([200, 201, 409], `ruling answered ${res.status} ${JSON.stringify(res.json)}`).toContain(res.status);
  }

  private async ruleAgain(): Promise<void> {
    const ruled = await this.sc.pool.query(`SELECT id, status FROM objections WHERE status IN ('UPHELD', 'REJECTED')`);
    const row = this.pick(ruled.rows);
    if (!row) {
      return;
    }
    const same = this.chance(0.5);
    const decision = (row.status === 'UPHELD') === same ? 'UPHOLD' : 'REJECT';
    const res = await this.scApi('POST', `/admin/objections/${row.id}/ruling`, this.sc.tokenFor('reviewer-2', 'reviewer'), {
      decision,
      note: 'ruling sent again',
    });
    expect(res.status, `second ruling ${decision} on ${row.status}: ${JSON.stringify(res.json)}`).toBe(same ? 200 : 409);
  }

  private async sweepRefunds(): Promise<void> {
    const lostAnswer = this.chance(0.6);
    if (lostAnswer) {
      await this.reg.gw('POST', '/control/faults', { holdRefundMs: 400 });
    }
    await this.reg.refunds.sweepOnce();
    if (lostAnswer) {
      await this.reg.gw('POST', '/control/faults', { holdRefundMs: 0 });
    }
  }

  private async pump(): Promise<void> {
    await this.bus.collect();
    await this.bus.deliver({
      duplicate: 0.25,
      shuffle: true,
      limit: this.chance(0.5) ? 1 + this.int(8) : undefined,
    });
  }

  private async stageResults(): Promise<void> {
    const at = new Date(this.res.clock.now().getTime() + (this.pick([30000, 120000, 600000]) as number));
    await this.resApi('POST', '/admin/results/revisions', this.res.adminToken(), {
      publishAt: at.toISOString(),
      reason: 'random staging',
    });
  }

  private async lookup(): Promise<void> {
    const app = this.pick(this.apps.filter((a) => a.roll));
    if (!app) {
      return;
    }
    const now = this.res.clock.now();
    const live = await this.res.pool.query(
      `SELECT revision FROM result_revisions WHERE publish_at <= $1 ORDER BY publish_at DESC, revision DESC LIMIT 1`,
      [now],
    );
    const res = await this.resApi('GET', `/results/lookup?rollNo=${app.roll}&dob=${app.dob}`);
    const expected = live.rows[0]?.revision as number | undefined;
    if (expected === undefined) {
      expect(res.status, `a result was served before any revision was due: ${JSON.stringify(res.json)}`).toBe(404);
    } else if (res.status === 200) {
      expect(res.json.revision, 'lookup served a revision that is not the newest one that is due').toBe(expected);
    } else {
      expect(res.status).toBe(404);
    }
  }

  private async auditsDuringRun(): Promise<void> {
    const fees = await this.regApi('GET', '/admin/audit/fees', this.reg.tokenFor('a', 'admin'));
    expect(fees.json, 'fee audit').toMatchObject({ ok: true });
    const refunds = (await this.regApi('GET', '/admin/audit/refunds', this.reg.tokenFor('a', 'admin'))).json;
    expect(refunds.refundsForObjectionsNotUpheld, 'refunds for objections that were not upheld').toEqual([]);
    expect(refunds.refundAmountNotEqualToFee, 'refund amounts').toEqual([]);
    expect(refunds.objectionsWithMoreThanOneRefundIssuedEvent, 'duplicate refund events').toEqual([]);
    expect(refunds.refundsWithoutIssuedEvent, 'refunds without event').toEqual([]);
    expect(refunds.succeededRefundsWithoutSucceededPayment, 'refunds without payment').toEqual([]);
    expect((await this.scApi('GET', '/admin/audit/scoring', this.sc.adminToken())).json.ok, 'scoring audit').toBe(true);
    expect((await this.scApi('GET', '/admin/audit/objections', this.sc.adminToken())).json.ok, 'objection audit').toBe(true);
    expect((await this.resApi('GET', '/admin/audit/results', this.res.adminToken())).json.ok, 'results audit').toBe(true);
  }

  private async notQuiet(): Promise<string | null> {
    if (this.bus.pending() > 0) {
      return `${this.bus.pending()} events are still waiting`;
    }
    const open = await this.reg.pool.query(
      `SELECT id, purpose, status, gateway_ref FROM payments WHERE status IN ('PENDING', 'DISPUTED')`,
    );
    if (open.rowCount) {
      const parts: string[] = [];
      for (const p of open.rows) {
        parts.push(`${p.purpose} ${p.status} ${p.id} gateway says ${await this.gwStatus(p.id)}`);
      }
      return `payments not final: ${parts.join('; ')}`;
    }
    const refunds = await this.reg.pool.query(`SELECT id, attempts, last_error FROM refunds WHERE status = 'PENDING'`);
    if (refunds.rowCount) {
      return `refunds still pending: ${JSON.stringify(refunds.rows)}`;
    }
    const audit = (await this.scApi('GET', '/admin/audit/scoring', this.sc.adminToken())).json;
    const rescoring = await this.sc.pool.query(`SELECT count(*)::int AS n FROM revision_runs WHERE status = 'RESCORING'`);
    if (audit.pendingScoring !== 0 || rescoring.rows[0].n !== 0) {
      return `scoring not finished: ${JSON.stringify(audit)}`;
    }
    return null;
  }

  async settle(): Promise<void> {
    await this.reg.gw('POST', '/control/faults', {
      callbackCopies: 1,
      lateCallbackCopies: 0,
      dropCallbacks: false,
      queryMode: 'truth',
      holdCreateMs: 0,
      holdRefundMs: 0,
      refundMode: 'instant',
    });
    await this.reg.gw('POST', '/control/flush-late');
    this.reg.advanceClock(15 * 60_000);
    let quietRounds = 0;
    for (let i = 0; i < 80 && quietRounds < 2; i += 1) {
      await this.payPendingAtGateway(this.chance(0.8) ? 'SUCCEEDED' : 'FAILED');
      await this.reg.payments.sweepOnce();
      const disputed = await this.reg.pool.query(`SELECT id FROM payments WHERE status = 'DISPUTED'`);
      for (const row of disputed.rows) {
        await this.resolveDispute(row.id);
      }
      await this.reg.gw('POST', '/control/settle-refunds');
      await this.reg.refunds.sweepOnce();
      await this.sc.marks.scoreAll();
      await this.sc.marks.advanceRuns();
      await this.bus.collect();
      await this.bus.deliver({ duplicate: 0, shuffle: false });
      quietRounds = (await this.notQuiet()) === null ? quietRounds + 1 : 0;
    }
    expect(await this.notQuiet(), 'the system did not settle').toBeNull();
  }

  async finish(): Promise<void> {
    await this.settle();

    const unpaid = await this.reg.pool.query(`SELECT id FROM applicants WHERE status = 'REGISTERED'`);
    for (const row of unpaid.rows) {
      await this.regApi('POST', `/applicants/${row.id}/fee-payment`, this.app(row.id)?.token);
    }
    await this.payPendingAtGateway();
    await this.settle();

    const complete = await this.reg.pool.query(`SELECT id FROM applicants WHERE status = 'COMPLETE'`);
    for (const row of complete.rows) {
      const app = this.app(row.id) as App;
      if (!app.roll) {
        this.rollCounter += 1;
        app.roll = rollOf(this.rollCounter);
        app.shift = 1 + this.int(3);
        await this.sc.addCandidate(app.roll, app.shift, 1, app.id);
      }
      if (!app.sheet) {
        await this.insertSheet(app);
      }
    }
    await this.publishKey();
    const refresh = await this.scApi('POST', '/admin/normalisations', this.sc.adminToken());
    expect(refresh.status, JSON.stringify(refresh.json)).toBe(202);
    await this.settle();

    for (const app of this.apps.filter((a) => a.roll && this.chance(0.5))) {
      await this.scApi('POST', '/objections', this.sc.tokenFor(app.id, 'candidate'), {
        questionNo: 1 + this.int(QUESTIONS),
        reason: 'objection raised while finishing',
      });
    }
    await this.settle();
    const raised = await this.reg.pool.query(`SELECT id, applicant_id FROM objections WHERE status = 'RAISED'`);
    for (const row of raised.rows) {
      await this.regApi('POST', `/objections/${row.id}/fee-payment`, this.app(row.applicant_id)?.token);
    }
    await this.payPendingAtGateway();
    await this.settle();
    const paid = await this.sc.pool.query(`SELECT id FROM objections WHERE status = 'PAID'`);
    for (const row of paid.rows) {
      await this.ruleOne(row.id);
    }
    await this.settle();
  }

  private async payPendingAtGateway(outcome: 'SUCCEEDED' | 'FAILED' = 'SUCCEEDED'): Promise<void> {
    const pending = await this.reg.pool.query(`SELECT id FROM payments WHERE status = 'PENDING'`);
    for (const row of pending.rows) {
      if ((await this.gwStatus(row.id)) === 'PENDING') {
        await this.reg.gw('POST', `/control/pay/${row.id}`, { outcome });
      }
    }
  }

  async verifyEnd(): Promise<{ candidates: number; objections: number; refunds: number; revisions: number }> {
    expect(this.serverErrors, 'a service answered with a 5xx').toEqual([]);
    expect(this.bus.dead, 'messages that could never be handled').toEqual([]);

    const payments = await this.reg.pool.query(`SELECT id, applicant_id, purpose, status, amount_paise FROM payments`);
    const succeededPerApplicant = new Map<string, number>();
    for (const p of payments.rows) {
      const truth = await this.gwStatus(p.id);
      expect(p.status === 'SUCCEEDED', `payment ${p.id} is ${p.status} here and ${truth} at the gateway`).toBe(truth === 'SUCCEEDED');
      if (p.purpose === 'EXAM_FEE' && truth === 'SUCCEEDED') {
        succeededPerApplicant.set(p.applicant_id, (succeededPerApplicant.get(p.applicant_id) ?? 0) + 1);
      }
    }
    for (const [applicant, n] of succeededPerApplicant) {
      expect(n, `applicant ${applicant} was charged the exam fee ${n} times`).toBe(1);
    }
    const applicants = await this.reg.pool.query(`SELECT id, status, waiver_eligible FROM applicants`);
    for (const a of applicants.rows) {
      const paid = succeededPerApplicant.has(a.id);
      expect(a.status === 'COMPLETE', `applicant ${a.id} is ${a.status} with waiver ${a.waiver_eligible} and paid ${paid}`).toBe(a.waiver_eligible || paid);
    }
    expect((await this.regApi('GET', '/admin/audit/fees', this.reg.tokenFor('a', 'admin'))).json.ok).toBe(true);

    const refundAudit = (await this.regApi('GET', '/admin/audit/refunds', this.reg.tokenFor('a', 'admin'))).json;
    expect(refundAudit, 'refund audit').toMatchObject({ ok: true });
    const ledger = (await this.reg.gw('GET', '/control/ledger')).json;
    const objections = await this.sc.pool.query(`SELECT id, status, fee_payment_id, fee_paise FROM objections`);
    const localObjections = await this.reg.pool.query(`SELECT id, status FROM objections`);
    const local = new Map(localObjections.rows.map((r) => [r.id as string, r.status as string]));
    let upheld = 0;
    for (const o of objections.rows) {
      const want = o.status === 'AWAITING_FEE' || o.status === 'PAID' ? 'RAISED' : o.status;
      expect(local.get(o.id), `objection ${o.id} is ${o.status} in scoring`).toBe(want);
      const fee = await this.reg.pool.query(
        `SELECT id, status FROM payments WHERE objection_id = $1 AND status = 'SUCCEEDED'`,
        [o.id],
      );
      expect(fee.rowCount === 1, `objection ${o.id} is ${o.status} with ${fee.rowCount} succeeded fee payments`).toBe(o.status !== 'AWAITING_FEE');
      if (o.status !== 'AWAITING_FEE') {
        expect(fee.rows[0].id).toBe(o.fee_payment_id);
        const refund = await this.reg.pool.query(`SELECT status, amount_paise FROM refunds WHERE objection_id = $1`, [o.id]);
        if (o.status === 'UPHELD') {
          upheld += 1;
          expect(refund.rows, `upheld objection ${o.id} should have exactly one refund`).toHaveLength(1);
          expect(refund.rows[0]).toMatchObject({ status: 'SUCCEEDED', amount_paise: o.fee_paise });
          expect(ledger.refunds[o.fee_payment_id], 'the gateway refunded this fee once').toBe(1);
          expect(ledger.refundedPaise[o.fee_payment_id]).toBe(o.fee_paise);
        } else {
          expect(refund.rows, `objection ${o.id} is ${o.status} and must not be refunded`).toHaveLength(0);
          expect(ledger.refunds[o.fee_payment_id]).toBeUndefined();
        }
      }
    }
    expect(ledger.refundTotal, 'every refund at the gateway belongs to an upheld objection').toBe(upheld);
    expect((await this.scApi('GET', '/admin/audit/objections', this.sc.adminToken())).json).toMatchObject({ ok: true });

    const scoring = (await this.scApi('GET', '/admin/audit/scoring', this.sc.adminToken())).json;
    expect(scoring).toMatchObject({ ok: true, pendingScoring: 0, openRuns: 0, failedRuns: 0, latestNormalisationCurrent: true });
    const expectedNorm = await this.verifyScoring();
    const revisions = await this.verifyResults(expectedNorm);

    return {
      candidates: this.apps.filter((a) => a.roll).length,
      objections: objections.rowCount ?? 0,
      refunds: upheld,
      revisions,
    };
  }

  private async verifyScoring(): Promise<Map<string, { norm: string; wrong: number }>> {
    const keys = await this.sc.pool.query(
      `SELECT ak.shift, ak.question_no, ak.answer, ak.dropped
       FROM answer_keys ak
       WHERE ak.version = (SELECT max(version) FROM key_shifts k WHERE k.shift = ak.shift)
       ORDER BY ak.shift, ak.question_no`,
    );
    const keyOf = new Map<number, { answer: string | null; dropped: boolean }[]>();
    for (const k of keys.rows) {
      const list = keyOf.get(k.shift) ?? [];
      list.push({ answer: k.answer, dropped: k.dropped });
      keyOf.set(k.shift, list);
    }
    const sheets = await this.sc.pool.query(`SELECT id, roll_no, shift, answers FROM sheets WHERE status = 'READ' ORDER BY roll_no`);
    const rows: { roll: string; shift: number; quarters: number; wrong: number }[] = [];
    for (const s of sheets.rows) {
      const key = keyOf.get(s.shift) as { answer: string | null; dropped: boolean }[];
      let quarters = 0;
      let wrong = 0;
      (s.answers as (string | null)[]).forEach((given, i) => {
        const k = key[i] as { answer: string | null; dropped: boolean };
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
      const stored = await this.sc.pool.query(
        `SELECT sc.quarters, sc.wrong FROM scores sc
         WHERE sc.sheet_id = $1 AND sc.key_version = (SELECT max(version) FROM key_shifts k WHERE k.shift = $2)`,
        [s.id, s.shift],
      );
      expect(stored.rows[0], `sheet of ${s.roll_no} has no score against the newest key`).toBeDefined();
      expect(stored.rows[0].quarters, `score of ${s.roll_no}`).toBe(quarters);
      rows.push({ roll: s.roll_no, shift: s.shift, quarters, wrong });
    }
    const latest = await this.sc.pool.query(
      `SELECT ns.roll_no, ns.normalised::text AS normalised FROM normalised_scores ns
       WHERE ns.norm_version = (SELECT max(version) FROM normalisation_versions)`,
    );
    const stats = (values: Decimal[]) => {
      const n = new D(values.length);
      const mean = values.reduce((a, b) => a.plus(b), new D(0)).div(n);
      const variance = values.reduce((a, b) => a.plus(b.minus(mean).pow(2)), new D(0)).div(n);
      return { mean, sd: variance.sqrt() };
    };
    const out = new Map<string, { norm: string; wrong: number }>();
    if (rows.length === 0) {
      expect(latest.rowCount).toBe(0);
      return out;
    }
    const overall = stats(rows.map((r) => new D(r.quarters).div(4)));
    const perShift = new Map<number, { mean: Decimal; sd: Decimal }>();
    for (const shift of new Set(rows.map((r) => r.shift))) {
      perShift.set(shift, stats(rows.filter((r) => r.shift === shift).map((r) => new D(r.quarters).div(4))));
    }
    for (const r of rows) {
      const s = perShift.get(r.shift) as { mean: Decimal; sd: Decimal };
      const raw = new D(r.quarters).div(4);
      const value = s.sd.isZero() ? overall.mean : overall.mean.plus(overall.sd.mul(raw.minus(s.mean)).div(s.sd));
      out.set(r.roll, { norm: value.toDecimalPlaces(2, D.ROUND_HALF_UP).toFixed(2), wrong: r.wrong });
    }
    expect(latest.rowCount, 'normalised rows').toBe(rows.length);
    for (const row of latest.rows) {
      expect(row.normalised, `normalised marks of ${row.roll_no}`).toBe(out.get(row.roll_no)?.norm);
    }
    return out;
  }

  private async verifyResults(expected: Map<string, { norm: string; wrong: number }>): Promise<number> {
    await this.bus.collect();
    await this.bus.deliver({ duplicate: 0, shuffle: false });
    const before = (await this.resApi('GET', '/admin/audit/results', this.res.adminToken())).json;
    expect(before.ok, 'results audit before staging').toBe(true);
    if (expected.size === 0) {
      return 0;
    }
    const readiness = await this.resApi('GET', '/admin/results/readiness', this.res.adminToken());
    const alreadyStaged = (readiness.json.blockers as string[]).some((b) => b.includes('already staged'));
    let publishAt: Date;
    if (alreadyStaged) {
      const last = await this.res.pool.query(`SELECT publish_at FROM result_revisions ORDER BY revision DESC LIMIT 1`);
      publishAt = last.rows[0].publish_at;
    } else {
      expect(readiness.json, 'results should be ready to stage once everything has settled').toMatchObject({ canStage: true });
      publishAt = new Date(this.res.clock.now().getTime() + 3_600_000);
      const staged = await this.resApi('POST', '/admin/results/revisions', this.res.adminToken(), {
        publishAt: publishAt.toISOString(),
        reason: 'final staging for the check',
      });
      expect(staged.status, JSON.stringify(staged.json)).toBe(201);
    }
    const latestPublishAt = (await this.res.pool.query(`SELECT max(publish_at) AS t FROM result_revisions`)).rows[0].t as Date;
    this.res.clock.set(new Date(latestPublishAt.getTime() - 1));
    for (const app of this.apps.filter((a) => a.roll)) {
      const early = await this.resApi('GET', `/results/lookup?rollNo=${app.roll}&dob=${app.dob}`);
      const live = await this.res.pool.query(`SELECT revision FROM result_revisions WHERE publish_at <= $1 ORDER BY revision DESC LIMIT 1`, [this.res.clock.now()]);
      if (live.rowCount === 0) {
        expect(early.status, 'a result was served before the publish minute').toBe(404);
      }
    }
    this.res.clock.set(latestPublishAt);
    const people = this.apps.filter((a) => a.roll);
    const ranked = people.map((a) => ({ app: a, ...(expected.get(a.roll as string) as { norm: string; wrong: number }) }));
    for (const entry of ranked) {
      const better = ranked.filter(
        (o) =>
          Number(o.norm) > Number(entry.norm) ||
          (Number(o.norm) === Number(entry.norm) && o.wrong < entry.wrong) ||
          (Number(o.norm) === Number(entry.norm) && o.wrong === entry.wrong && o.app.dob < entry.app.dob),
      ).length;
      const got = await this.resApi('GET', `/results/lookup?rollNo=${entry.app.roll}&dob=${entry.app.dob}`);
      expect(got.status, `lookup of ${entry.app.roll}: ${JSON.stringify(got.json)}`).toBe(200);
      expect(got.json.normalisedMarks, `normalised marks served for ${entry.app.roll}`).toBe(entry.norm);
      expect(got.json.rank, `rank served for ${entry.app.roll}`).toBe(1 + better);
      const wrongDob = await this.resApi('GET', `/results/lookup?rollNo=${entry.app.roll}&dob=1980-01-01`);
      expect(wrongDob.status).toBe(404);
    }
    await this.res.service.announceDue();
    const audit = (await this.resApi('GET', '/admin/audit/results', this.res.adminToken())).json;
    expect(audit.ok, 'results audit at the end').toBe(true);
    return audit.revisions as number;
  }
}

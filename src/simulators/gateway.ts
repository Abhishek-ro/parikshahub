import { randomUUID } from 'node:crypto';
import express from 'express';
import { sign } from '../common/signing.js';
import { sleep } from '../common/util.js';

export interface GatewayFaults {
  holdCreateMs: number;
  callbackCopies: number;
  lateCallbackCopies: number;
  dropCallbacks: boolean;
  queryMode: 'truth' | 'pending' | 'failed' | 'unavailable';
  holdRefundMs: number;
  refundMode: 'instant' | 'pending' | 'reject';
}

type GatewayStatus = 'PENDING' | 'SUCCEEDED' | 'FAILED';

interface GatewayPayment {
  gatewayRef: string;
  reference: string;
  customerRef: string;
  idempotencyKey: string;
  amountPaise: number;
  status: GatewayStatus;
  callbackUrl: string;
}

interface GatewayRefund {
  gatewayRef: string;
  reference: string;
  paymentReference: string;
  idempotencyKey: string;
  amountPaise: number;
  status: GatewayStatus;
}

interface QueuedCallback {
  url: string;
  body: string;
}

function defaultFaults(): GatewayFaults {
  return {
    holdCreateMs: 0,
    callbackCopies: 1,
    lateCallbackCopies: 0,
    dropCallbacks: false,
    queryMode: 'truth',
    holdRefundMs: 0,
    refundMode: 'instant',
  };
}

export function createGatewaySim(secret: string) {
  const byReference = new Map<string, GatewayPayment>();
  const byKey = new Map<string, GatewayPayment>();
  let faults = defaultFaults();
  const refundsByKey = new Map<string, GatewayRefund>();
  const refundsByReference = new Map<string, GatewayRefund>();
  let late: QueuedCallback[] = [];

  async function deliver(url: string, body: string): Promise<number | string> {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-gateway-signature': sign(secret, body) },
        body,
      });
      return res.status;
    } catch (err) {
      return String(err);
    }
  }

  const app = express();
  app.use(express.json());
  app.get('/health', (_req, res) => {
    res.json({ service: 'gateway-simulator', status: 'ok' });
  });

  app.post('/payments', async (req, res) => {
    const { idempotencyKey, reference, customerRef, amountPaise, callbackUrl } = req.body as {
      idempotencyKey: string;
      reference: string;
      customerRef: string;
      amountPaise: number;
      callbackUrl: string;
    };
    let payment = byKey.get(idempotencyKey);
    if (!payment) {
      payment = {
        gatewayRef: `gw_${randomUUID()}`,
        reference,
        customerRef,
        idempotencyKey,
        amountPaise,
        status: 'PENDING',
        callbackUrl,
      };
      byKey.set(idempotencyKey, payment);
      byReference.set(reference, payment);
    }
    if (faults.holdCreateMs > 0) {
      await sleep(faults.holdCreateMs);
    }
    res.status(201).json({ gatewayRef: payment.gatewayRef, status: payment.status });
  });

  app.get('/payments/by-reference/:reference', (req, res) => {
    const payment = byReference.get(req.params.reference);
    if (faults.queryMode === 'unavailable') {
      res.status(503).json({ error: 'unavailable' });
      return;
    }
    if (!payment) {
      res.status(404).json({ error: 'not found' });
      return;
    }
    let status: GatewayStatus = payment.status;
    if (faults.queryMode === 'pending') {
      status = 'PENDING';
    } else if (faults.queryMode === 'failed') {
      status = 'FAILED';
    }
    res.json({ gatewayRef: payment.gatewayRef, status, customerRef: payment.customerRef });
  });

  app.post('/refunds', async (req, res) => {
    const { idempotencyKey, reference, paymentReference, amountPaise } = req.body as {
      idempotencyKey: string;
      reference: string;
      paymentReference: string;
      amountPaise: number;
    };
    let refund = refundsByKey.get(idempotencyKey);
    if (!refund) {
      const payment = byReference.get(paymentReference);
      if (!payment || payment.status !== 'SUCCEEDED') {
        res.status(404).json({ error: 'no succeeded payment with that reference' });
        return;
      }
      if (faults.refundMode === 'reject') {
        res.status(422).json({ error: 'refunds are switched off' });
        return;
      }
      let already = 0;
      for (const other of refundsByKey.values()) {
        if (other.paymentReference === paymentReference && other.status !== 'FAILED') {
          already += other.amountPaise;
        }
      }
      if (already + amountPaise > payment.amountPaise) {
        res.status(422).json({ error: 'payment is already refunded' });
        return;
      }
      refund = {
        gatewayRef: `rf_${randomUUID()}`,
        reference,
        paymentReference,
        idempotencyKey,
        amountPaise,
        status: faults.refundMode === 'pending' ? 'PENDING' : 'SUCCEEDED',
      };
      refundsByKey.set(idempotencyKey, refund);
      refundsByReference.set(reference, refund);
    }
    if (faults.holdRefundMs > 0) {
      await sleep(faults.holdRefundMs);
    }
    res.status(201).json({ gatewayRef: refund.gatewayRef, status: refund.status });
  });

  app.get('/refunds/by-reference/:reference', (req, res) => {
    const refund = refundsByReference.get(req.params.reference);
    if (!refund) {
      res.status(404).json({ error: 'not found' });
      return;
    }
    res.json({ gatewayRef: refund.gatewayRef, status: refund.status });
  });

  app.post('/control/settle-refunds', (_req, res) => {
    let settled = 0;
    for (const refund of refundsByKey.values()) {
      if (refund.status === 'PENDING') {
        refund.status = 'SUCCEEDED';
        settled += 1;
      }
    }
    res.json({ settled });
  });

  app.post('/control/pay/:reference', async (req, res) => {
    const payment = byReference.get(req.params.reference);
    if (!payment) {
      res.status(404).json({ error: 'not found' });
      return;
    }
    const outcome = (req.body as { outcome?: GatewayStatus }).outcome ?? 'SUCCEEDED';
    payment.status = outcome;
    const body = JSON.stringify({
      eventId: `evt_${payment.gatewayRef}_${outcome}`,
      reference: payment.reference,
      gatewayRef: payment.gatewayRef,
      status: outcome,
      amountPaise: payment.amountPaise,
    });
    const delivered: (number | string)[] = [];
    if (!faults.dropCallbacks) {
      for (let i = 0; i < faults.callbackCopies; i += 1) {
        delivered.push(await deliver(payment.callbackUrl, body));
      }
    }
    for (let i = 0; i < faults.lateCallbackCopies; i += 1) {
      late.push({ url: payment.callbackUrl, body });
    }
    res.json({ delivered, queuedLate: late.length });
  });

  app.post('/control/flush-late', async (_req, res) => {
    const queued = late;
    late = [];
    const delivered: (number | string)[] = [];
    for (const item of queued) {
      delivered.push(await deliver(item.url, item.body));
    }
    res.json({ delivered });
  });

  app.post('/control/faults', (req, res) => {
    faults = { ...faults, ...(req.body as Partial<GatewayFaults>) };
    res.json(faults);
  });

  app.post('/control/reset', (_req, res) => {
    byReference.clear();
    byKey.clear();
    refundsByKey.clear();
    refundsByReference.clear();
    late = [];
    faults = defaultFaults();
    res.json({ ok: true });
  });

  app.get('/control/ledger', (_req, res) => {
    const charges: Record<string, number> = {};
    const created: Record<string, number> = {};
    for (const payment of byReference.values()) {
      created[payment.customerRef] = (created[payment.customerRef] ?? 0) + 1;
      if (payment.status === 'SUCCEEDED') {
        charges[payment.customerRef] = (charges[payment.customerRef] ?? 0) + 1;
      }
    }
    const refunds: Record<string, number> = {};
    const refundedPaise: Record<string, number> = {};
    for (const refund of refundsByKey.values()) {
      if (refund.status !== 'FAILED') {
        refunds[refund.paymentReference] = (refunds[refund.paymentReference] ?? 0) + 1;
        refundedPaise[refund.paymentReference] =
          (refundedPaise[refund.paymentReference] ?? 0) + refund.amountPaise;
      }
    }
    res.json({ charges, created, total: byReference.size, refunds, refundedPaise, refundTotal: refundsByKey.size });
  });

  return {
    app,
    getFaults: () => faults,
    paymentCount: () => byReference.size,
  };
}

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
  };
}

export function createGatewaySim(secret: string) {
  const byReference = new Map<string, GatewayPayment>();
  const byKey = new Map<string, GatewayPayment>();
  let faults = defaultFaults();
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
    res.json({ charges, created, total: byReference.size });
  });

  return {
    app,
    getFaults: () => faults,
    paymentCount: () => byReference.size,
  };
}

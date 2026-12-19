import express from 'express';
import { sign, verifySignature } from '../common/signing.js';
import { sleep } from '../common/util.js';

export type VendorChannel = 'sms' | 'whatsapp';

export interface ChannelFaults {
  perSecond: number;
  dropEvery: number;
  failEvery: number;
  loseResponseEvery: number;
  down: boolean;
  receiptDelayMs: number;
  receiptCopies: number;
}

export interface DepartmentFault {
  mode: 'ok' | 'down' | 'slow' | 'lose_first' | 'reject';
  slowMs: number;
}

function defaultChannel(): ChannelFaults {
  return { perSecond: 0, dropEvery: 0, failEvery: 0, loseResponseEvery: 0, down: false, receiptDelayMs: 0, receiptCopies: 1 };
}

interface ChannelState {
  accepted: number;
  rateLimited: number;
  rejected: number;
  lostResponses: number;
  receiptsSent: number;
  dropped: number;
  failed: number;
  delivered: number;
  window: number[];
  sendsByRef: Map<string, number>;
  byRef: Map<string, { messageId: string; status: string }>;
}

function newChannelState(): ChannelState {
  return {
    accepted: 0,
    rateLimited: 0,
    rejected: 0,
    lostResponses: 0,
    receiptsSent: 0,
    dropped: 0,
    failed: 0,
    delivered: 0,
    window: [],
    sendsByRef: new Map(),
    byRef: new Map(),
  };
}

interface DepartmentState {
  accepted: { revision: number; key: string; at: string }[];
  keys: Set<string>;
  requests: number;
  duplicates: number;
  badSignature: number;
  lostResponses: number;
}

export function createVendorSim(options: { secret: string; departmentSecret: string; callbackBase: string }) {
  const app = express();
  app.disable('x-powered-by');
  app.use(
    express.json({
      limit: '1mb',
      verify: (req, _res, buf) => {
        (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
      },
    }),
  );

  let callbackBase = options.callbackBase;
  const faults: Record<VendorChannel, ChannelFaults> = { sms: defaultChannel(), whatsapp: defaultChannel() };
  const state: Record<VendorChannel, ChannelState> = { sms: newChannelState(), whatsapp: newChannelState() };
  let deptFaults = new Map<string, DepartmentFault>();
  let departments = new Map<string, DepartmentState>();
  let messageCounter = 0;

  function channelOf(value: string): VendorChannel | null {
    return value === 'sms' || value === 'whatsapp' ? value : null;
  }

  async function sendReceipt(channel: VendorChannel, clientRef: string, messageId: string, status: 'DELIVERED' | 'FAILED', reason?: string) {
    const f = faults[channel];
    if (f.receiptDelayMs > 0) {
      await sleep(f.receiptDelayMs);
    }
    const body = JSON.stringify({ messageId, clientRef, status, ...(reason ? { reason } : {}) });
    for (let copy = 0; copy < Math.max(1, f.receiptCopies); copy += 1) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          const res = await fetch(`${callbackBase}/${channel}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-vendor-signature': sign(options.secret, body) },
            body,
            signal: AbortSignal.timeout(3000),
          });
          if (res.ok) {
            state[channel].receiptsSent += 1;
            break;
          }
        } catch {
          // try again below
        }
        await sleep(300);
      }
    }
  }

  app.get('/health', (_req, res) => {
    res.json({ service: 'vendor-sim', status: 'ok' });
  });

  app.post('/:channel/send', (req, res) => {
    const channel = channelOf(String(req.params.channel));
    if (!channel) {
      res.status(404).json({ error: 'unknown channel' });
      return;
    }
    const f = faults[channel];
    const st = state[channel];
    const { to, text, clientRef } = (req.body ?? {}) as { to?: string; text?: string; clientRef?: string };
    if (f.down) {
      res.status(503).json({ error: 'vendor unavailable' });
      return;
    }
    if (typeof to !== 'string' || typeof text !== 'string' || typeof clientRef !== 'string') {
      res.status(400).json({ error: 'to, text and clientRef are required' });
      return;
    }
    const now = Date.now();
    if (f.perSecond > 0) {
      st.window = st.window.filter((t) => now - t < 1000);
      if (st.window.length >= f.perSecond) {
        const wait = Math.max(1000 - (now - (st.window[0] ?? now)), 50);
        st.rateLimited += 1;
        res.setHeader('retry-after', String(Math.ceil(wait / 1000)));
        res.setHeader('x-retry-after-ms', String(wait));
        res.status(429).json({ error: 'rate limit exceeded' });
        return;
      }
      st.window.push(now);
    }
    if (to.startsWith('000')) {
      st.rejected += 1;
      res.status(422).json({ error: 'invalid number' });
      return;
    }
    messageCounter += 1;
    st.accepted += 1;
    const messageId = `${channel}-${messageCounter}`;
    st.sendsByRef.set(clientRef, (st.sendsByRef.get(clientRef) ?? 0) + 1);
    const n = st.accepted;
    let fate: 'DELIVERED' | 'FAILED' | 'DROPPED' = 'DELIVERED';
    if (f.dropEvery > 0 && n % f.dropEvery === 0) {
      fate = 'DROPPED';
    } else if (f.failEvery > 0 && n % f.failEvery === 0) {
      fate = 'FAILED';
    }
    st.byRef.set(clientRef, { messageId, status: fate });
    if (fate === 'DROPPED') {
      st.dropped += 1;
    } else if (fate === 'FAILED') {
      st.failed += 1;
      void sendReceipt(channel, clientRef, messageId, 'FAILED', 'handset unreachable');
    } else {
      st.delivered += 1;
      void sendReceipt(channel, clientRef, messageId, 'DELIVERED');
    }
    if (f.loseResponseEvery > 0 && n % f.loseResponseEvery === 0) {
      st.lostResponses += 1;
      req.socket.destroy();
      return;
    }
    res.status(202).json({ messageId });
  });

  app.get('/:channel/lookup', (req, res) => {
    const channel = channelOf(String(req.params.channel));
    if (!channel) {
      res.status(404).json({ error: 'unknown channel' });
      return;
    }
    if (faults[channel].down) {
      res.status(503).json({ error: 'vendor unavailable' });
      return;
    }
    const hit = state[channel].byRef.get(String(req.query.clientRef ?? ''));
    res.json(hit ? { found: true, messageId: hit.messageId } : { found: false });
  });

  app.post('/departments/:id/revisions', async (req, res) => {
    const id = String(req.params.id);
    let d = departments.get(id);
    if (!d) {
      d = { accepted: [], keys: new Set(), requests: 0, duplicates: 0, badSignature: 0, lostResponses: 0 };
      departments.set(id, d);
    }
    d.requests += 1;
    const raw = (req as express.Request & { rawBody?: Buffer }).rawBody ?? Buffer.from('');
    if (!verifySignature(options.departmentSecret, raw, req.header('x-signature'))) {
      d.badSignature += 1;
      res.status(401).json({ error: 'bad signature' });
      return;
    }
    const fault = deptFaults.get(id) ?? { mode: 'ok', slowMs: 0 };
    if (fault.mode === 'down') {
      res.status(503).json({ error: 'department system is down' });
      return;
    }
    if (fault.mode === 'reject') {
      res.status(400).json({ error: 'department refuses this notice' });
      return;
    }
    if (fault.mode === 'slow') {
      await sleep(fault.slowMs);
    }
    const key = req.header('idempotency-key') ?? '';
    const revision = Number((req.body as { revision?: unknown })?.revision);
    if (!key || !Number.isInteger(revision)) {
      res.status(400).json({ error: 'idempotency-key and revision are required' });
      return;
    }
    const first = !d.keys.has(key);
    if (first) {
      d.keys.add(key);
      d.accepted.push({ revision, key, at: new Date().toISOString() });
    } else {
      d.duplicates += 1;
    }
    if (fault.mode === 'lose_first' && first) {
      d.lostResponses += 1;
      req.socket.destroy();
      return;
    }
    res.json({ ok: true, duplicate: !first });
  });

  app.put('/control/faults/:channel', (req, res) => {
    const channel = channelOf(String(req.params.channel));
    if (!channel) {
      res.status(404).json({ error: 'unknown channel' });
      return;
    }
    faults[channel] = { ...faults[channel], ...(req.body as Partial<ChannelFaults>) };
    res.json(faults[channel]);
  });

  app.put('/control/departments/:id', (req, res) => {
    const next = { mode: 'ok', slowMs: 0, ...(req.body as Partial<DepartmentFault>) } as DepartmentFault;
    deptFaults.set(String(req.params.id), next);
    res.json(next);
  });

  app.put('/control/config', (req, res) => {
    const body = req.body as { callbackBase?: string };
    if (typeof body.callbackBase === 'string') {
      callbackBase = body.callbackBase;
    }
    res.json({ callbackBase });
  });

  app.post('/control/reset', (_req, res) => {
    faults.sms = defaultChannel();
    faults.whatsapp = defaultChannel();
    state.sms = newChannelState();
    state.whatsapp = newChannelState();
    deptFaults = new Map();
    departments = new Map();
    res.json({ ok: true });
  });

  app.get('/control/ledger', (_req, res) => {
    const view = (channel: VendorChannel) => {
      const st = state[channel];
      const counts = [...st.sendsByRef.values()];
      return {
        accepted: st.accepted,
        rateLimited: st.rateLimited,
        rejected: st.rejected,
        lostResponses: st.lostResponses,
        delivered: st.delivered,
        failed: st.failed,
        dropped: st.dropped,
        receiptsSent: st.receiptsSent,
        distinctRefs: st.sendsByRef.size,
        maxSendsPerRef: counts.length === 0 ? 0 : Math.max(...counts),
        refsSentMoreThanOnce: [...st.sendsByRef.entries()].filter(([, n]) => n > 1).map(([ref]) => ref).slice(0, 20),
      };
    };
    const depts: Record<string, unknown> = {};
    for (const [id, d] of departments) {
      depts[id] = {
        requests: d.requests,
        duplicates: d.duplicates,
        badSignature: d.badSignature,
        lostResponses: d.lostResponses,
        accepted: d.accepted,
      };
    }
    res.json({ sms: view('sms'), whatsapp: view('whatsapp'), departments: depts });
  });

  return { app };
}

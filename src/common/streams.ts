import type { Redis } from 'ioredis';
import { envelopeSchema, type EventEnvelope } from './events.js';
import type { Logger } from './logger.js';
import { parkedName } from './parked.js';
import { runWithTrace } from './trace.js';
import { applyVersionPolicy, type VersionPolicies } from './versions.js';

export interface ConsumerOptions {
  redis: Redis;
  stream: string;
  group: string;
  consumer: string;
  handler: (event: EventEnvelope) => Promise<void>;
  versions?: VersionPolicies;
  logger: Logger;
  blockMs?: number;
  claimIdleMs?: number;
  claimEveryMs?: number;
  maxDeliveries?: number;
}

type StreamEntry = [string, string[]];
type ReadReply = [string, StreamEntry[]][] | null;
type PendingEntry = [string, string, number, number];

function fieldValue(fields: string[], name: string): string {
  for (let i = 0; i < fields.length - 1; i += 2) {
    if (fields[i] === name) {
      return fields[i + 1] ?? '';
    }
  }
  return '';
}

export function dlqName(group: string): string {
  return `dlq.${group}`;
}

export function startConsumer(opts: ConsumerOptions): { stop: () => Promise<void> } {
  const blockMs = opts.blockMs ?? 1000;
  const claimIdleMs = opts.claimIdleMs ?? 30000;
  const claimEveryMs = opts.claimEveryMs ?? 5000;
  const maxDeliveries = opts.maxDeliveries ?? 5;
  const control = opts.redis;
  const reader = opts.redis.duplicate();
  let running = true;

  async function moveToDlq(id: string, raw: string, reason: string): Promise<void> {
    await control.xadd(dlqName(opts.group), '*', 'data', raw, 'reason', reason, 'sourceId', id);
    await control.xack(opts.stream, opts.group, id);
    opts.logger.error({ id, reason, stream: opts.stream }, 'message moved to dead-letter stream');
  }

  async function park(id: string, raw: string, envelope: EventEnvelope, knownVersion: number): Promise<void> {
    await control
      .multi()
      .xadd(
        parkedName(opts.group),
        '*',
        'data',
        raw,
        'type',
        envelope.type,
        'version',
        String(envelope.version),
        'knownVersion',
        String(knownVersion),
        'sourceStream',
        opts.stream,
        'sourceId',
        id,
        'parkedAt',
        String(Date.now()),
      )
      .xack(opts.stream, opts.group, id)
      .exec();
    opts.logger.warn(
      { eventId: envelope.eventId, type: envelope.type, version: envelope.version, knownVersion },
      'event is newer than this consumer understands, parked until it is upgraded',
    );
  }

  async function handleMessage(id: string, fields: string[]): Promise<void> {
    const raw = fieldValue(fields, 'data');
    let envelope: EventEnvelope;
    try {
      envelope = envelopeSchema.parse(JSON.parse(raw));
    } catch {
      await moveToDlq(id, raw, 'invalid envelope');
      return;
    }
    const decision = applyVersionPolicy(envelope, opts.versions);
    if (decision.kind === 'park') {
      await park(id, raw, envelope, decision.knownVersion);
      return;
    }
    if (decision.kind === 'broken') {
      await moveToDlq(id, raw, decision.reason);
      return;
    }
    envelope = decision.envelope;
    try {
      await runWithTrace(envelope.traceId, () => opts.handler(envelope));
      await control.xack(opts.stream, opts.group, id);
    } catch (err) {
      opts.logger.warn(
        { err, eventId: envelope.eventId, type: envelope.type },
        'handler failed, message stays pending for retry',
      );
    }
  }

  async function claimStale(): Promise<void> {
    const pending = (await control.xpending(
      opts.stream,
      opts.group,
      '-',
      '+',
      100,
    )) as PendingEntry[];
    const stale = pending.filter((entry) => entry[2] >= claimIdleMs);
    if (stale.length === 0) {
      return;
    }
    for (const [id, , , deliveries] of stale) {
      if (deliveries >= maxDeliveries) {
        const entries = (await control.xrange(opts.stream, id, id)) as StreamEntry[];
        const raw = entries[0] ? fieldValue(entries[0][1], 'data') : '';
        await moveToDlq(id, raw, 'max deliveries reached');
      }
    }
    const retryIds = stale.filter((entry) => entry[3] < maxDeliveries).map((entry) => entry[0]);
    if (retryIds.length === 0) {
      return;
    }
    const claimed = (await control.xclaim(
      opts.stream,
      opts.group,
      opts.consumer,
      claimIdleMs,
      ...retryIds,
    )) as (StreamEntry | null)[];
    for (const entry of claimed) {
      if (entry) {
        await handleMessage(entry[0], entry[1]);
      }
    }
  }

  async function ensureGroup(): Promise<void> {
    try {
      await control.xgroup('CREATE', opts.stream, opts.group, '0', 'MKSTREAM');
    } catch (err) {
      if (!String(err).includes('BUSYGROUP')) {
        throw err;
      }
    }
  }

  const loop = (async () => {
    await ensureGroup();
    let lastClaim = Date.now();
    while (running) {
      try {
        const reply = (await reader.xreadgroup(
          'GROUP',
          opts.group,
          opts.consumer,
          'COUNT',
          50,
          'BLOCK',
          blockMs,
          'STREAMS',
          opts.stream,
          '>',
        )) as ReadReply;
        if (reply) {
          for (const [, entries] of reply) {
            for (const [id, fields] of entries) {
              await handleMessage(id, fields);
            }
          }
        }
        if (Date.now() - lastClaim >= claimEveryMs) {
          lastClaim = Date.now();
          await claimStale();
        }
      } catch (err) {
        if (!running) {
          break;
        }
        opts.logger.error({ err }, 'consumer loop error');
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
  })();

  return {
    stop: async () => {
      running = false;
      await loop;
      reader.disconnect();
    },
  };
}

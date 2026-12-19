import type { Redis } from 'ioredis';
import { tx, type Client, type Pool } from './db.js';
import { buildEnvelope, type EventEnvelope, type NewEvent } from './events.js';
import type { Logger } from './logger.js';
import { sleep } from './util.js';

export async function addEvent(
  client: Client,
  producer: string,
  input: NewEvent,
  now: Date,
): Promise<EventEnvelope> {
  const envelope = buildEnvelope(producer, input, now);
  await client.query(
    `INSERT INTO outbox (event_id, type, version, aggregate_id, trace_id, occurred_at, payload)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      envelope.eventId,
      envelope.type,
      envelope.version,
      envelope.aggregateId,
      envelope.traceId,
      envelope.occurredAt,
      JSON.stringify(envelope.payload),
    ],
  );
  return envelope;
}

export async function addEvents(
  client: Client,
  producer: string,
  inputs: NewEvent[],
  now: Date,
  chunkSize = 5000,
): Promise<void> {
  for (let i = 0; i < inputs.length; i += chunkSize) {
    const envelopes = inputs.slice(i, i + chunkSize).map((input) => buildEnvelope(producer, input, now));
    await client.query(
      `INSERT INTO outbox (event_id, type, version, aggregate_id, trace_id, occurred_at, payload)
       SELECT * FROM unnest($1::uuid[], $2::text[], $3::int[], $4::text[], $5::text[], $6::timestamptz[], $7::jsonb[])`,
      [
        envelopes.map((e) => e.eventId),
        envelopes.map((e) => e.type),
        envelopes.map((e) => e.version),
        envelopes.map((e) => e.aggregateId),
        envelopes.map((e) => e.traceId),
        envelopes.map((e) => e.occurredAt),
        envelopes.map((e) => JSON.stringify(e.payload)),
      ],
    );
  }
}

export interface RelayOptions {
  pool: Pool;
  redis: Redis;
  producer: string;
  stream: string;
  batchSize?: number;
  maxLen?: number;
}

interface OutboxRow {
  id: string;
  event_id: string;
  type: string;
  version: number;
  aggregate_id: string;
  trace_id: string;
  occurred_at: Date;
  payload: Record<string, unknown>;
}

export async function relayOnce(opts: RelayOptions): Promise<number> {
  const batchSize = opts.batchSize ?? 100;
  const maxLen = opts.maxLen ?? 200000;
  return tx(opts.pool, async (client) => {
    const { rows } = await client.query<OutboxRow>(
      `SELECT id, event_id, type, version, aggregate_id, trace_id, occurred_at, payload
       FROM outbox
       WHERE published_at IS NULL
       ORDER BY id
       LIMIT $1
       FOR UPDATE SKIP LOCKED`,
      [batchSize],
    );
    if (rows.length === 0) {
      return 0;
    }
    const pipeline = opts.redis.pipeline();
    for (const row of rows) {
      const envelope: EventEnvelope = {
        eventId: row.event_id,
        type: row.type,
        version: row.version,
        occurredAt: row.occurred_at.toISOString(),
        traceId: row.trace_id,
        producer: opts.producer,
        aggregateId: row.aggregate_id,
        payload: row.payload,
      };
      pipeline.xadd(opts.stream, 'MAXLEN', '~', maxLen, '*', 'data', JSON.stringify(envelope));
    }
    const results = await pipeline.exec();
    const failure = results?.find(([err]) => err !== null);
    if (failure?.[0]) {
      throw failure[0];
    }
    await client.query(`UPDATE outbox SET published_at = now() WHERE id = ANY($1::bigint[])`, [
      rows.map((r) => r.id),
    ]);
    return rows.length;
  });
}

export function startRelay(opts: RelayOptions & { logger: Logger; idleMs?: number }): {
  stop: () => Promise<void>;
} {
  const idleMs = opts.idleMs ?? 200;
  let running = true;
  const loop = (async () => {
    while (running) {
      try {
        const published = await relayOnce(opts);
        if (published === 0) {
          await sleep(idleMs);
        }
      } catch (err) {
        opts.logger.error({ err }, 'outbox relay failed');
        await sleep(1000);
      }
    }
  })();
  return {
    stop: async () => {
      running = false;
      await loop;
    },
  };
}

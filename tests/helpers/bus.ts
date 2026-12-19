import type { Pool } from '../../src/common/db.js';
import type { EventEnvelope } from '../../src/common/events.js';

export type Rng = () => number;

export function seededRng(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface Subscriber {
  name: string;
  from: string[];
  handle(event: EventEnvelope): Promise<unknown>;
}

interface Waiting {
  event: EventEnvelope;
  failures: number;
}

export class Bus {
  private readonly cursors = new Map<string, number>();
  private readonly queues = new Map<string, Waiting[]>();
  readonly dead: { subscriber: string; type: string; error: string }[] = [];
  delivered = 0;
  duplicated = 0;
  retried = 0;

  constructor(
    private readonly sources: Record<string, Pool>,
    private readonly subscribers: Subscriber[],
    private readonly rng: Rng,
    private readonly maxFailures = 40,
  ) {
    for (const sub of subscribers) {
      this.queues.set(sub.name, []);
    }
  }

  async collect(): Promise<number> {
    let added = 0;
    for (const [producer, pool] of Object.entries(this.sources)) {
      const after = this.cursors.get(producer) ?? 0;
      const rows = await pool.query(
        `SELECT id, event_id, type, version, aggregate_id, trace_id, occurred_at, payload
         FROM outbox WHERE id > $1 ORDER BY id`,
        [after],
      );
      for (const row of rows.rows) {
        const event: EventEnvelope = {
          eventId: row.event_id,
          type: row.type,
          version: row.version,
          occurredAt: row.occurred_at.toISOString(),
          traceId: row.trace_id,
          producer,
          aggregateId: row.aggregate_id,
          payload: row.payload,
        };
        for (const sub of this.subscribers) {
          if (sub.from.includes(producer)) {
            this.queues.get(sub.name)?.push({ event, failures: 0 });
            added += 1;
          }
        }
        this.cursors.set(producer, row.id);
      }
    }
    return added;
  }

  pending(): number {
    let n = 0;
    for (const queue of this.queues.values()) {
      n += queue.length;
    }
    return n;
  }

  async deliver(opts: { duplicate: number; shuffle: boolean; limit?: number }): Promise<number> {
    let handled = 0;
    for (const sub of this.subscribers) {
      const queue = this.queues.get(sub.name) as Waiting[];
      if (queue.length === 0) {
        continue;
      }
      const batch = queue.splice(0, opts.limit === undefined ? queue.length : Math.min(opts.limit, queue.length));
      if (opts.shuffle) {
        for (let i = batch.length - 1; i > 0; i -= 1) {
          const j = Math.floor(this.rng() * (i + 1));
          [batch[i], batch[j]] = [batch[j] as Waiting, batch[i] as Waiting];
        }
      }
      for (const item of batch) {
        try {
          await sub.handle(item.event);
          handled += 1;
          this.delivered += 1;
          if (opts.duplicate > 0 && this.rng() < opts.duplicate) {
            await sub.handle(item.event);
            this.duplicated += 1;
          }
        } catch (err) {
          item.failures += 1;
          this.retried += 1;
          if (item.failures >= this.maxFailures) {
            this.dead.push({ subscriber: sub.name, type: item.event.type, error: String(err) });
          } else {
            queue.push(item);
          }
        }
      }
    }
    return handled;
  }
}

import type { Redis } from 'ioredis';

type StreamEntry = [string, string[]];

export interface ParkedEvent {
  group: string;
  parkedId: string;
  type: string;
  version: number;
  knownVersion: number;
  sourceStream: string;
  eventId: string;
}

export function parkedName(group: string): string {
  return `parked.${group}`;
}

function field(fields: string[], name: string): string {
  for (let i = 0; i < fields.length - 1; i += 2) {
    if (fields[i] === name) {
      return fields[i + 1] ?? '';
    }
  }
  return '';
}

async function parkedStreams(redis: Redis): Promise<string[]> {
  const found: string[] = [];
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', 'parked.*', 'COUNT', 100);
    cursor = next;
    found.push(...keys);
  } while (cursor !== '0');
  return found.sort();
}

export async function listParked(redis: Redis, group?: string): Promise<ParkedEvent[]> {
  const streams = group ? [parkedName(group)] : await parkedStreams(redis);
  const out: ParkedEvent[] = [];
  for (const stream of streams) {
    const entries = (await redis.xrange(stream, '-', '+')) as StreamEntry[];
    for (const [id, fields] of entries) {
      let eventId = '';
      try {
        eventId = String((JSON.parse(field(fields, 'data')) as { eventId?: string }).eventId ?? '');
      } catch {
        eventId = '';
      }
      out.push({
        group: stream.slice('parked.'.length),
        parkedId: id,
        type: field(fields, 'type'),
        version: Number(field(fields, 'version')),
        knownVersion: Number(field(fields, 'knownVersion')),
        sourceStream: field(fields, 'sourceStream'),
        eventId,
      });
    }
  }
  return out;
}

export async function replayParked(redis: Redis, group?: string, limit = 100000): Promise<number> {
  const streams = group ? [parkedName(group)] : await parkedStreams(redis);
  let replayed = 0;
  for (const stream of streams) {
    const entries = (await redis.xrange(stream, '-', '+', 'COUNT', limit)) as StreamEntry[];
    for (const [id, fields] of entries) {
      const source = field(fields, 'sourceStream');
      const raw = field(fields, 'data');
      if (!source || !raw) {
        continue;
      }
      await redis.multi().xadd(source, '*', 'data', raw).xdel(stream, id).exec();
      replayed += 1;
    }
  }
  return replayed;
}

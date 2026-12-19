import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { currentTraceId, newTraceId } from './trace.js';

export const envelopeSchema = z.object({
  eventId: z.uuid(),
  type: z.string().min(1),
  version: z.number().int().positive(),
  occurredAt: z.string().min(1),
  traceId: z.string().min(1),
  producer: z.string().min(1),
  aggregateId: z.string().min(1),
  payload: z.record(z.string(), z.unknown()),
});

export type EventEnvelope = z.infer<typeof envelopeSchema>;

export interface NewEvent {
  type: string;
  version?: number;
  aggregateId: string;
  payload: Record<string, unknown>;
}

export function buildEnvelope(producer: string, input: NewEvent, now: Date): EventEnvelope {
  return {
    eventId: randomUUID(),
    type: input.type,
    version: input.version ?? 1,
    occurredAt: now.toISOString(),
    traceId: currentTraceId() ?? newTraceId(),
    producer,
    aggregateId: input.aggregateId,
    payload: input.payload,
  };
}

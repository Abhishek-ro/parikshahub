import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

const store = new AsyncLocalStorage<{ traceId: string }>();

export function newTraceId(): string {
  return randomUUID();
}

export function currentTraceId(): string | undefined {
  return store.getStore()?.traceId;
}

export function runWithTrace<T>(traceId: string, fn: () => T): T {
  return store.run({ traceId }, fn);
}

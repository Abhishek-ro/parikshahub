import type { EventEnvelope } from './events.js';

export type Upcaster = (payload: Record<string, unknown>) => Record<string, unknown>;

export interface EventVersionPolicy {
  current: number;
  upcasters?: Record<number, Upcaster>;
}

export type VersionPolicies = Record<string, EventVersionPolicy>;

export type VersionDecision =
  | { kind: 'handle'; envelope: EventEnvelope }
  | { kind: 'park'; knownVersion: number }
  | { kind: 'broken'; reason: string };

export function currentVersions(types: readonly string[]): VersionPolicies {
  const policies: VersionPolicies = {};
  for (const type of types) {
    policies[type] = { current: 1 };
  }
  return policies;
}

export function applyVersionPolicy(envelope: EventEnvelope, policies?: VersionPolicies): VersionDecision {
  const policy = policies?.[envelope.type];
  if (!policy || envelope.version === policy.current) {
    return { kind: 'handle', envelope };
  }
  if (envelope.version > policy.current) {
    return { kind: 'park', knownVersion: policy.current };
  }
  let payload = envelope.payload;
  for (let version = envelope.version; version < policy.current; version += 1) {
    const upcast = policy.upcasters?.[version];
    if (!upcast) {
      return { kind: 'broken', reason: `no upcaster from version ${version} of ${envelope.type}` };
    }
    try {
      payload = upcast(payload);
    } catch {
      return { kind: 'broken', reason: `upcaster from version ${version} of ${envelope.type} failed` };
    }
  }
  return { kind: 'handle', envelope: { ...envelope, version: policy.current, payload } };
}

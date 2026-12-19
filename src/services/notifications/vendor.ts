export type Channel = 'SMS' | 'WHATSAPP';

export type SendOutcome =
  | { kind: 'accepted'; messageId: string | null }
  | { kind: 'rate_limited'; retryAfterMs: number }
  | { kind: 'rejected'; reason: string }
  | { kind: 'retry'; reason: string };

export interface VendorClient {
  send(channel: Channel, input: { to: string; text: string; clientRef: string }): Promise<SendOutcome>;
  lookup(channel: Channel, clientRef: string): Promise<{ found: boolean; messageId: string | null } | null>;
}

function path(channel: Channel): string {
  return channel === 'SMS' ? 'sms' : 'whatsapp';
}

export function httpVendor(baseUrl: string, timeoutMs: number): VendorClient {
  return {
    async send(channel, input) {
      try {
        const res = await fetch(`${baseUrl}/${path(channel)}/send`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(input),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.status === 429) {
          const header = Number(res.headers.get('x-retry-after-ms') ?? '');
          const seconds = Number(res.headers.get('retry-after') ?? '1');
          const ms = Number.isFinite(header) && header > 0 ? header : Math.max(seconds, 1) * 1000;
          return { kind: 'rate_limited', retryAfterMs: ms };
        }
        if (res.status >= 500) {
          return { kind: 'retry', reason: `vendor answered ${res.status}` };
        }
        if (res.status >= 400) {
          return { kind: 'rejected', reason: `vendor answered ${res.status}` };
        }
        const body = (await res.json().catch(() => ({}))) as { messageId?: unknown };
        return { kind: 'accepted', messageId: typeof body.messageId === 'string' ? body.messageId : null };
      } catch (err) {
        return { kind: 'retry', reason: err instanceof Error ? err.message : 'request failed' };
      }
    },
    async lookup(channel, clientRef) {
      try {
        const res = await fetch(`${baseUrl}/${path(channel)}/lookup?clientRef=${encodeURIComponent(clientRef)}`, {
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) {
          return null;
        }
        const body = (await res.json()) as { found?: boolean; messageId?: string };
        return { found: body.found === true, messageId: body.messageId ?? null };
      } catch {
        return null;
      }
    },
  };
}

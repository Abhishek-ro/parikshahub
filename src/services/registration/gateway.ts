export type GatewayStatus = 'PENDING' | 'SUCCEEDED' | 'FAILED' | 'NOT_FOUND';

export interface CreatePaymentInput {
  idempotencyKey: string;
  reference: string;
  customerRef: string;
  amountPaise: number;
  callbackUrl: string;
}

export interface GatewayClient {
  createPayment(input: CreatePaymentInput): Promise<{ gatewayRef: string }>;
  queryByReference(reference: string): Promise<{ status: GatewayStatus; gatewayRef?: string }>;
}

export function httpGatewayClient(baseUrl: string, timeoutMs: number): GatewayClient {
  return {
    async createPayment(input) {
      const res = await fetch(`${baseUrl}/payments`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        throw new Error(`gateway create failed with ${res.status}`);
      }
      const body = (await res.json()) as { gatewayRef: string };
      return { gatewayRef: body.gatewayRef };
    },
    async queryByReference(reference) {
      const res = await fetch(`${baseUrl}/payments/by-reference/${reference}`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status === 404) {
        return { status: 'NOT_FOUND' };
      }
      if (!res.ok) {
        throw new Error(`gateway query failed with ${res.status}`);
      }
      const body = (await res.json()) as { status: GatewayStatus; gatewayRef?: string };
      return { status: body.status, gatewayRef: body.gatewayRef };
    },
  };
}

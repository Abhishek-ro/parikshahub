export type GatewayStatus = 'PENDING' | 'SUCCEEDED' | 'FAILED' | 'NOT_FOUND';

export interface CreatePaymentInput {
  idempotencyKey: string;
  reference: string;
  customerRef: string;
  amountPaise: number;
  callbackUrl: string;
}

export interface CreateRefundInput {
  idempotencyKey: string;
  reference: string;
  paymentReference: string;
  amountPaise: number;
}

export class GatewayRejected extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface GatewayClient {
  createPayment(input: CreatePaymentInput): Promise<{ gatewayRef: string }>;
  queryByReference(reference: string): Promise<{ status: GatewayStatus; gatewayRef?: string }>;
  createRefund(input: CreateRefundInput): Promise<{ gatewayRef: string; status: GatewayStatus }>;
  queryRefund(reference: string): Promise<{ status: GatewayStatus; gatewayRef?: string }>;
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
    async createRefund(input) {
      const res = await fetch(`${baseUrl}/refunds`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status >= 400 && res.status < 500) {
        throw new GatewayRejected(res.status, `gateway refused the refund with ${res.status}`);
      }
      if (!res.ok) {
        throw new Error(`gateway refund failed with ${res.status}`);
      }
      const body = (await res.json()) as { gatewayRef: string; status: GatewayStatus };
      return { gatewayRef: body.gatewayRef, status: body.status };
    },
    async queryRefund(reference) {
      const res = await fetch(`${baseUrl}/refunds/by-reference/${reference}`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status === 404) {
        return { status: 'NOT_FOUND' };
      }
      if (!res.ok) {
        throw new Error(`gateway refund query failed with ${res.status}`);
      }
      const body = (await res.json()) as { status: GatewayStatus; gatewayRef?: string };
      return { status: body.status, gatewayRef: body.gatewayRef };
    },
  };
}

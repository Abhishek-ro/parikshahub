import { buildApi } from './api.js';
import { PaymentService, type PaymentDeps } from './payments.js';
import { RefundService } from './refunds.js';

export function createRegistration(deps: PaymentDeps) {
  const payments = new PaymentService(deps);
  const refunds = new RefundService(deps);
  const app = buildApi(deps, payments, refunds);
  return { app, payments, refunds };
}

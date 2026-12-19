import { buildApi } from './api.js';
import { PaymentService, type PaymentDeps } from './payments.js';

export function createRegistration(deps: PaymentDeps) {
  const payments = new PaymentService(deps);
  const app = buildApi(deps, payments);
  return { app, payments };
}

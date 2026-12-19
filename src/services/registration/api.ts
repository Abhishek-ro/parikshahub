import { z } from 'zod';
import { authenticate, requireRole, requireSelfOrRole, signToken } from '../../common/auth.js';
import { createApp, errorHandler, HttpError } from '../../common/http.js';
import { registerApplicant, registerSchema } from './applicants.js';
import { feeAudit } from './audit.js';
import type { PaymentDeps, PaymentService } from './payments.js';

export function buildApi(deps: PaymentDeps, payments: PaymentService) {
  const app = createApp('registration');
  const auth = authenticate(deps.config.jwtSecret);

  app.post('/applicants', async (req, res) => {
    const input = registerSchema.parse(req.body);
    const created = await registerApplicant(deps.pool, deps.clock, input);
    const token = signToken({ sub: created.applicantId, role: 'candidate' }, deps.config.jwtSecret);
    res.status(201).json({ ...created, token });
  });

  app.get('/applicants/:id', auth, requireSelfOrRole('id', 'admin', 'ops'), async (req, res) => {
    const result = await deps.pool.query(
      `SELECT id, full_name, date_of_birth, email, phone, district_pref_1, district_pref_2,
              district_pref_3, needs_ground_floor, needs_scribe, waiver_eligible, status, applied_at
       FROM applicants WHERE id = $1`,
      [req.params.id],
    );
    if (result.rowCount === 0) {
      throw new HttpError(404, 'applicant not found', 'not_found');
    }
    res.json(result.rows[0]);
  });

  app.post('/applicants/:id/fee-payment', auth, requireSelfOrRole('id'), async (req, res) => {
    const view = await payments.startFeePayment(String(req.params.id));
    res.status(view.status === 'PENDING' ? 202 : 200).json(view);
  });

  app.get(
    '/applicants/:id/fee-payment',
    auth,
    requireSelfOrRole('id', 'admin', 'ops'),
    async (req, res) => {
      res.json(await payments.getFeePayment(String(req.params.id)));
    },
  );

  app.post('/gateway/callback', async (req, res) => {
    const result = await payments.handleCallback(req.rawBody, req.header('x-gateway-signature'));
    res.status(200).json(result);
  });

  app.get('/admin/audit/fees', auth, requireRole('admin', 'ops'), async (_req, res) => {
    res.json(await feeAudit(deps.pool));
  });

  app.post('/admin/payments/:id/resolve-dispute', auth, requireRole('admin'), async (req, res) => {
    const body = z.object({ outcome: z.enum(['SUCCEEDED', 'FAILED']) }).parse(req.body);
    const changed = await payments.resolveDispute(String(req.params.id), body.outcome);
    res.json({ changed });
  });

  app.use(errorHandler(deps.logger));
  return app;
}

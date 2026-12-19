import { z } from 'zod';
import { authenticate, requireRole, requireSelfOrRole, signToken } from '../../common/auth.js';
import { createApp, errorHandler, HttpError } from '../../common/http.js';
import { registerApplicant, registerSchema } from './applicants.js';
import { feeAudit } from './audit.js';
import type { PaymentDeps, PaymentService } from './payments.js';
import type { RefundService } from './refunds.js';

export function buildApi(deps: PaymentDeps, payments: PaymentService, refunds: RefundService) {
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

  app.post('/objections/:objectionId/fee-payment', auth, requireRole('candidate'), async (req, res) => {
    const objectionId = z.uuid().parse(req.params.objectionId);
    const view = await payments.startObjectionFeePayment(req.auth?.sub ?? '', objectionId);
    res.status(view.status === 'PENDING' ? 202 : 200).json(view);
  });

  app.get(
    '/objections/:objectionId/fee-payment',
    auth,
    requireRole('candidate', 'admin', 'ops'),
    async (req, res) => {
      const objectionId = z.uuid().parse(req.params.objectionId);
      const owner = req.auth?.role === 'candidate' ? (req.auth.sub ?? '') : null;
      res.json(await payments.getObjectionFeePayment(objectionId, owner));
    },
  );

  app.get('/applicants/:id/refunds', auth, requireSelfOrRole('id', 'admin', 'ops'), async (req, res) => {
    res.json(await refunds.listForApplicant(z.uuid().parse(req.params.id)));
  });

  app.get('/admin/refunds', auth, requireRole('admin', 'ops'), async (req, res) => {
    const status = z.enum(['PENDING', 'SUCCEEDED', 'FAILED']).optional().parse(req.query.status);
    const limit = z.coerce.number().int().min(1).max(1000).default(100).parse(req.query.limit);
    res.json(await refunds.list(status ?? null, limit));
  });

  app.get('/admin/audit/refunds', auth, requireRole('admin', 'ops'), async (_req, res) => {
    res.json(await refunds.audit());
  });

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

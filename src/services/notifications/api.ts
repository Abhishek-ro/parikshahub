import { z } from 'zod';
import { authenticate, requireRole } from '../../common/auth.js';
import { createApp, errorHandler } from '../../common/http.js';
import type { Logger } from '../../common/logger.js';
import type { NotificationsConfig } from './config.js';
import { departmentSchema, type NotificationsService } from './service.js';

const idParam = z.string().min(1).max(60).regex(/^[A-Za-z0-9_-]+$/);

export function buildApi(deps: { config: NotificationsConfig; logger: Logger }, service: NotificationsService) {
  const app = createApp('notifications');
  const auth = authenticate(deps.config.jwtSecret);

  app.post('/callbacks/:channel', async (req, res) => {
    res.json(
      await service.recordReceipt(String(req.params.channel), req.rawBody, req.header('x-vendor-signature'), req.body),
    );
  });

  app.get('/admin/notifications/summary', auth, requireRole('admin', 'ops'), async (_req, res) => {
    res.json(await service.summary());
  });

  app.get('/admin/notifications/applicants/:applicantId', auth, requireRole('admin', 'ops'), async (req, res) => {
    const applicantId = z.uuid().parse(req.params.applicantId);
    res.json(await service.forApplicant(applicantId));
  });

  app.get('/admin/departments', auth, requireRole('admin', 'ops'), async (_req, res) => {
    res.json(await service.listDepartments());
  });

  app.put('/admin/departments/:id', auth, requireRole('admin'), async (req, res) => {
    const id = idParam.parse(req.params.id);
    const input = departmentSchema.parse(req.body);
    res.json(await service.putDepartment(id, input));
  });

  app.get('/admin/departments/deliveries', auth, requireRole('admin', 'ops'), async (req, res) => {
    const revision = z.coerce.number().int().min(1).optional().parse(req.query.revision);
    res.json(await service.listDeliveries(revision ?? null));
  });

  app.post('/admin/departments/:id/deliveries/:revision/retry', auth, requireRole('admin', 'ops'), async (req, res) => {
    const id = idParam.parse(req.params.id);
    const revision = z.coerce.number().int().min(1).parse(req.params.revision);
    res.json(await service.retryDelivery(id, revision));
  });

  app.get('/admin/audit/notifications', auth, requireRole('admin', 'ops'), async (_req, res) => {
    res.json(await service.audit());
  });

  app.use(errorHandler(deps.logger));
  return app;
}

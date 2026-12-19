import type { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { authenticate, requireRole, requireSelfOrRole } from '../../common/auth.js';
import { createApp, errorHandler, HttpError } from '../../common/http.js';
import type { Logger } from '../../common/logger.js';
import { attendanceBatchSchema, type AttendanceService } from './attendance.js';
import type { CardService } from './cards.js';
import type { AllocationConfig } from './config.js';
import { centreSchema, type AllocationService } from './service.js';

const reissueSchema = z.object({
  reason: z.enum(['PHOTO_UPDATE', 'CORRECTION']).default('PHOTO_UPDATE'),
});

export function buildApi(
  deps: { config: AllocationConfig; logger: Logger },
  service: AllocationService,
  cards: CardService,
  attendance: AttendanceService,
) {
  const app = createApp('allocation');
  const auth = authenticate(deps.config.jwtSecret);

  function hubAccess(req: Request, res: Response, next: NextFunction): void {
    const claims = req.auth;
    if (!claims) {
      res.status(401).json({ error: 'missing token' });
      return;
    }
    if (claims.role === 'admin' || (claims.role === 'hub' && claims.sub === req.params.hubId)) {
      next();
      return;
    }
    res.status(403).json({ error: 'forbidden' });
  }

  app.post('/hubs/:hubId/attendance', auth, hubAccess, async (req, res) => {
    const hubId = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/).parse(req.params.hubId);
    const input = attendanceBatchSchema.parse(req.body);
    res.json(await attendance.ingest(hubId, input));
  });

  app.get('/admin/attendance/summary', auth, requireRole('admin', 'ops'), async (_req, res) => {
    res.json(await attendance.summary());
  });

  app.get('/admin/attendance/conflicts', auth, requireRole('admin', 'ops'), async (req, res) => {
    const limit = z.coerce.number().int().min(1).max(1000).default(100).parse(req.query.limit);
    res.json(await attendance.conflicts(limit));
  });

  app.get('/admin/audit/attendance', auth, requireRole('admin', 'ops'), async (_req, res) => {
    res.json(await attendance.audit());
  });

  app.put('/admin/centres/:id', auth, requireRole('admin'), async (req, res) => {
    const input = centreSchema.parse(req.body);
    await service.upsertCentre(String(req.params.id), input);
    res.json({ ok: true });
  });

  app.post('/admin/centres/:id/cancel', auth, requireRole('admin'), async (req, res) => {
    const { affected, ...summary } = await service.cancelCentre(String(req.params.id));
    const cardsIssued = await cards.issueCards({
      lane: 'urgent',
      reason: 'SEAT_CHANGE',
      applicantIds: affected,
      onlyExisting: true,
    });
    res.json({ ...summary, newCardVersions: cardsIssued.created });
  });

  app.post('/admin/allocation/runs', auth, requireRole('admin'), async (_req, res) => {
    res.status(201).json(await service.runFull());
  });

  app.get('/admin/allocation/runs', auth, requireRole('admin', 'ops'), async (_req, res) => {
    res.json(await service.listRuns());
  });

  app.get('/admin/allocation/unallocated', auth, requireRole('admin', 'ops'), async (req, res) => {
    const limit = z.coerce.number().int().min(1).max(1000).default(100).parse(req.query.limit);
    res.json(await service.listUnallocated(limit));
  });

  app.get('/admin/audit/allocation', auth, requireRole('admin', 'ops'), async (_req, res) => {
    res.json(await service.audit());
  });

  app.get('/applicants/:id/seat', auth, requireSelfOrRole('id', 'admin', 'ops'), async (req, res) => {
    res.json(await service.getSeat(String(req.params.id)));
  });

  app.post('/admin/admit-cards/generate', auth, requireRole('admin'), async (_req, res) => {
    const result = await cards.issueCards({ lane: 'bulk', reason: 'INITIAL' });
    res.status(202).json(result);
  });

  app.get('/admin/admit-cards/batches/:id', auth, requireRole('admin', 'ops'), async (req, res) => {
    res.json(await cards.batchProgress(String(req.params.id)));
  });

  app.get('/admin/audit/admit-cards', auth, requireRole('admin', 'ops'), async (_req, res) => {
    res.json(await cards.audit());
  });

  app.get('/applicants/:id/admit-card', auth, requireSelfOrRole('id', 'admin', 'ops'), async (req, res) => {
    res.json(await cards.getStatus(String(req.params.id)));
  });

  app.get(
    '/applicants/:id/admit-card/download',
    auth,
    requireSelfOrRole('id', 'admin', 'ops'),
    async (req, res) => {
      const result = await cards.download(String(req.params.id));
      if (result.kind === 'pending') {
        if (result.status.status === 'NO_SEAT') {
          throw new HttpError(409, 'no seat allocated yet', 'no_seat');
        }
        res.setHeader('Retry-After', '5');
        res.status(202).json(result.status);
        return;
      }
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `inline; filename="admit-card-v${result.version}.pdf"`);
      res.setHeader('Cache-Control', 'private, no-store');
      res.send(result.body);
    },
  );

  app.post(
    '/applicants/:id/admit-card/reissue',
    auth,
    requireSelfOrRole('id', 'admin'),
    async (req, res) => {
      const body = reissueSchema.parse(req.body ?? {});
      const result = await cards.issueCards({
        lane: 'urgent',
        reason: body.reason,
        applicantIds: [String(req.params.id)],
        force: true,
      });
      res.status(202).json({ newVersions: result.created });
    },
  );

  app.get('/verify/:token', async (req, res) => {
    res.json(await cards.verify(String(req.params.token)));
  });

  app.use(errorHandler(deps.logger));
  return app;
}

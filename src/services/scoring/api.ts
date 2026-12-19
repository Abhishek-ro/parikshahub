import express, { type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { authenticate, requireRole } from '../../common/auth.js';
import { createApp, errorHandler, HttpError } from '../../common/http.js';
import type { Logger } from '../../common/logger.js';
import type { ScoringConfig } from './config.js';
import { initialKeySchema, revisionSchema, type MarkService } from './marking.js';
import { raiseSchema, rulingSchema, type ObjectionService } from './objections.js';
import { manualReadingSchema, type ScanService } from './scan.js';

const refSchema = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/);

const openBatchSchema = z.object({
  batchId: refSchema,
  expectedSheets: z.number().int().min(1).max(1000000).optional(),
});

function hubAccess(req: Request, res: Response, next: NextFunction): void {
  const auth = req.auth;
  if (!auth) {
    res.status(401).json({ error: 'missing token' });
    return;
  }
  if (auth.role === 'admin' || (auth.role === 'hub' && auth.sub === req.params.hubId)) {
    next();
    return;
  }
  res.status(403).json({ error: 'forbidden' });
}

export function buildApi(
  deps: { config: ScoringConfig; logger: Logger },
  scan: ScanService,
  marks: MarkService,
  objections: ObjectionService,
) {
  const app = createApp('scoring');
  const auth = authenticate(deps.config.jwtSecret);

  app.post('/hubs/:hubId/batches', auth, hubAccess, async (req, res) => {
    const input = openBatchSchema.parse(req.body);
    const hubId = refSchema.parse(req.params.hubId);
    const { created, view } = await scan.openBatch(hubId, input.batchId, input.expectedSheets ?? null);
    res.status(created ? 201 : 200).json(view);
  });

  app.get('/hubs/:hubId/batches/:batchId', auth, hubAccess, async (req, res) => {
    const hubId = refSchema.parse(req.params.hubId);
    res.json(await scan.getBatch(hubId, refSchema.parse(req.params.batchId)));
  });

  app.put(
    '/hubs/:hubId/batches/:batchId/sheets/:sheetNo',
    auth,
    hubAccess,
    express.raw({ type: () => true, limit: deps.config.maxSheetBytes }),
    async (req, res) => {
      const hubId = refSchema.parse(req.params.hubId);
      const batchId = refSchema.parse(req.params.batchId);
      const sheetNo = z.coerce.number().int().min(1).max(10000000).parse(req.params.sheetNo);
      if (!Buffer.isBuffer(req.body)) {
        throw new HttpError(415, 'send the sheet as application/octet-stream', 'unsupported_media');
      }
      const outcome = await scan.ingest(hubId, batchId, sheetNo, req.body, req.header('x-content-sha256') ?? undefined);
      res.status(outcome.kind === 'new' ? 201 : 200).json({
        sheetId: outcome.sheetId,
        duplicate: outcome.kind !== 'new',
        ...(outcome.kind === 'duplicate_content' ? { duplicateOf: outcome.sheetId } : {}),
      });
    },
  );

  app.get('/admin/review', auth, requireRole('reviewer', 'admin'), async (req, res) => {
    const status = z.enum(['OPEN', 'RESOLVED', 'REJECTED']).default('OPEN').parse(req.query.status);
    const limit = z.coerce.number().int().min(1).max(1000).default(100).parse(req.query.limit);
    res.json(await scan.listReview(status, limit));
  });

  app.post('/admin/review/:id/resolve', auth, requireRole('reviewer', 'admin'), async (req, res) => {
    const id = z.coerce.number().int().min(1).parse(req.params.id);
    const input = manualReadingSchema.parse(req.body);
    res.json(await scan.resolveReview(id, req.auth?.sub ?? 'unknown', input));
  });

  app.post('/admin/review/:id/release', auth, requireRole('reviewer', 'admin'), async (req, res) => {
    const id = z.coerce.number().int().min(1).parse(req.params.id);
    const input = z.object({ note: z.string().min(3).max(500).optional() }).parse(req.body ?? {});
    res.json(await scan.releaseReview(id, req.auth?.sub ?? 'unknown', input.note));
  });

  app.post('/admin/review/:id/reject', auth, requireRole('reviewer', 'admin'), async (req, res) => {
    const id = z.coerce.number().int().min(1).parse(req.params.id);
    const input = z.object({ reason: z.string().min(3).max(500) }).parse(req.body);
    res.json(await scan.rejectReview(id, req.auth?.sub ?? 'unknown', input.reason));
  });

  app.get('/admin/scans/summary', auth, requireRole('admin', 'ops', 'reviewer'), async (_req, res) => {
    res.json(await scan.summary());
  });

  app.get('/admin/audit/scans', auth, requireRole('admin', 'ops'), async (_req, res) => {
    res.json(await scan.audit());
  });

  app.post('/admin/keys/initial', auth, requireRole('admin'), async (req, res) => {
    const input = initialKeySchema.parse(req.body);
    res.status(201).json(await marks.createInitialKey(req.auth?.sub ?? 'unknown', input));
  });

  app.post('/admin/keys/revisions', auth, requireRole('admin'), async (req, res) => {
    const input = revisionSchema.parse(req.body);
    res.status(201).json(await marks.createRevision(req.auth?.sub ?? 'unknown', input));
  });

  app.get('/admin/keys', auth, requireRole('admin', 'reviewer', 'ops'), async (_req, res) => {
    res.json(await marks.listKeys());
  });

  app.get('/admin/revisions', auth, requireRole('admin', 'ops'), async (_req, res) => {
    res.json(await marks.listRuns());
  });

  app.post('/admin/normalisations', auth, requireRole('admin'), async (_req, res) => {
    res.status(202).json(await marks.requestRefresh());
  });

  app.get('/admin/normalisations/latest', auth, requireRole('admin', 'ops'), async (_req, res) => {
    res.json(await marks.latestNormalisation());
  });

  app.get('/admin/sheets/:id/scores', auth, requireRole('admin', 'reviewer'), async (req, res) => {
    res.json(await marks.sheetScores(z.uuid().parse(req.params.id)));
  });

  app.post('/admin/sheets/:id/reject', auth, requireRole('admin', 'reviewer'), async (req, res) => {
    const input = z.object({ reason: z.string().min(3).max(500) }).parse(req.body);
    res.json(await marks.rejectSheet(z.uuid().parse(req.params.id), req.auth?.sub ?? 'unknown', input.reason));
  });

  app.post('/objections', auth, requireRole('candidate'), async (req, res) => {
    const input = raiseSchema.parse(req.body);
    const { created, objection } = await objections.raise(req.auth?.sub ?? '', input);
    res.status(created ? 201 : 200).json(objection);
  });

  app.get('/objections/mine', auth, requireRole('candidate'), async (req, res) => {
    res.json(await objections.listForApplicant(req.auth?.sub ?? ''));
  });

  app.get('/admin/objections', auth, requireRole('reviewer', 'admin', 'ops'), async (req, res) => {
    const status = z.enum(['AWAITING_FEE', 'PAID', 'UPHELD', 'REJECTED']).optional().parse(req.query.status);
    const limit = z.coerce.number().int().min(1).max(1000).default(100).parse(req.query.limit);
    res.json(await objections.list(status ?? null, limit));
  });

  app.post('/admin/objections/:id/ruling', auth, requireRole('reviewer', 'admin'), async (req, res) => {
    const input = rulingSchema.parse(req.body);
    const { objection, replay } = await objections.rule(
      req.auth?.sub ?? 'unknown',
      z.uuid().parse(req.params.id),
      input,
    );
    res.status(replay ? 200 : 201).json({ ...objection, replay });
  });

  app.get('/admin/audit/objections', auth, requireRole('admin', 'ops'), async (_req, res) => {
    res.json(await objections.audit());
  });

  app.get('/admin/audit/scoring', auth, requireRole('admin', 'ops'), async (_req, res) => {
    res.json(await marks.audit());
  });

  app.use(errorHandler(deps.logger));
  return app;
}

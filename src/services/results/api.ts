import { z } from 'zod';
import { authenticate, requireRole } from '../../common/auth.js';
import { createApp, errorHandler, HttpError } from '../../common/http.js';
import type { Logger } from '../../common/logger.js';
import type { ResultsConfig } from './config.js';
import type { LookupGuard } from './lookupGuard.js';
import { lookupSchema, ROLL_PATTERN, stageSchema, type ResultsService } from './service.js';

const meritQuery = z.object({
  revision: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(100),
  cursor: z
    .string()
    .regex(/^\d+:PH26\d{7}$/)
    .optional(),
});

export function buildApi(deps: { config: ResultsConfig; logger: Logger; guard?: LookupGuard }, service: ResultsService) {
  const app = createApp('results');
  const auth = authenticate(deps.config.jwtSecret);

  app.get('/results/lookup', async (req, res) => {
    const input = lookupSchema.parse({ rollNo: req.query.rollNo, dob: req.query.dob });
    const wait = (await deps.guard?.blockedFor(input.rollNo)) ?? 0;
    if (wait > 0) {
      res.set('retry-after', String(wait));
      throw new HttpError(429, 'too many wrong tries for this roll number, try again later', 'too_many_tries');
    }
    let found;
    try {
      found = await service.lookup(input.rollNo, input.dob);
    } catch (err) {
      if (err instanceof HttpError && err.code === 'not_found') {
        await deps.guard?.recordMiss(input.rollNo);
      }
      throw err;
    }
    res.set('cache-control', 'no-store');
    res.json(found);
  });

  app.get('/merit', auth, requireRole('department', 'admin'), async (req, res) => {
    const q = meritQuery.parse(req.query);
    let after: { rank: number; rollNo: string } | null = null;
    if (q.cursor) {
      const [rank, rollNo] = q.cursor.split(':');
      after = { rank: Number(rank), rollNo: rollNo as string };
    }
    res.json(await service.meritPage(q.revision ?? null, after, q.limit));
  });

  app.get('/admin/results/readiness', auth, requireRole('admin', 'ops'), async (_req, res) => {
    res.json(await service.readiness());
  });

  app.post('/admin/results/revisions', auth, requireRole('admin'), async (req, res) => {
    const input = stageSchema.parse(req.body);
    res.status(201).json(await service.stage(req.auth?.sub ?? 'unknown', input));
  });

  app.get('/admin/results/revisions', auth, requireRole('admin', 'ops', 'department'), async (_req, res) => {
    res.json(await service.listRevisions());
  });

  app.get('/admin/results/revisions/:revision/rebuild', auth, requireRole('admin', 'ops'), async (req, res) => {
    const revision = z.coerce.number().int().min(1).parse(req.params.revision);
    res.json(await service.rebuildCheck(revision));
  });

  app.get('/admin/results/candidates/:rollNo', auth, requireRole('admin'), async (req, res) => {
    const rollNo = String(req.params.rollNo);
    if (!ROLL_PATTERN.test(rollNo)) {
      throw new HttpError(400, 'bad roll number', 'validation');
    }
    res.json(await service.candidateHistory(rollNo));
  });

  app.get('/admin/audit/results', auth, requireRole('admin', 'ops'), async (_req, res) => {
    res.json(await service.audit());
  });

  app.use(errorHandler(deps.logger));
  return app;
}

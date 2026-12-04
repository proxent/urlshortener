import { timingSafeEqual } from 'node:crypto';
import express, { type ErrorRequestHandler } from 'express';
import { MAX_HIT_BATCH_ENTRIES } from './hitBatcher';

export const createHitCollector = (token: string, maxCodes: number) => {
  if (!token || !Number.isSafeInteger(maxCodes) || maxCodes < 1) {
    throw new Error('Invalid hit collector configuration');
  }
  const expectedToken = Buffer.from(`Bearer ${token}`);
  const totals = new Map<string, number>();
  let total = 0;
  let dropped = 0;
  const app = express();
  app.disable('x-powered-by');
  app.get('/healthz', (_req, res) => res.json({ status: 'ok' }));
  app.use((req, res, next) => {
    const provided = Buffer.from(req.get('authorization') ?? '');
    if (provided.length !== expectedToken.length || !timingSafeEqual(provided, expectedToken)) {
      return res.sendStatus(401);
    }
    next();
  });
  app.post('/batches', express.json({ limit: '256kb' }), (req, res) => {
    const batch: unknown = req.body;
    if (
      !Array.isArray(batch) ||
      batch.length === 0 ||
      batch.length > MAX_HIT_BATCH_ENTRIES ||
      !batch.every(
        (item) =>
          Array.isArray(item) &&
          item.length === 2 &&
          typeof item[0] === 'string' &&
          item[0].length > 0 &&
          item[0].length <= 128 &&
          Number.isSafeInteger(item[1]) &&
          item[1] > 0,
      )
    ) {
      return res.sendStatus(400);
    }
    const offered = batch.reduce((sum, [, count]) => sum + count, 0);
    if (!Number.isSafeInteger(offered) || !Number.isSafeInteger(total + dropped + offered)) {
      return res.sendStatus(400);
    }
    let accepted = 0;
    for (const [code, increment] of batch) {
      const previous = totals.get(code);
      if (previous === undefined && totals.size >= maxCodes) continue;
      totals.set(code, (previous ?? 0) + increment);
      accepted += increment;
    }
    total += accepted;
    dropped += offered - accepted;
    return res.json({ accepted, dropped: offered - accepted });
  });
  app.get('/counts/:code', (req, res) =>
    res.json({ code: req.params.code, hitCount: totals.get(req.params.code) ?? 0 }),
  );
  app.get('/stats', (_req, res) => res.json({ total, dropped, codes: totals.size }));
  const handleError: ErrorRequestHandler = (err, _req, res, next) => {
    if (res.headersSent) return next(err);
    return res.sendStatus(err.status === 413 ? 413 : 400);
  };
  app.use(handleError);
  return app;
};

if (require.main === module) {
  const app = createHitCollector(
    process.env.HIT_COLLECTOR_TOKEN ?? '',
    Number(process.env.HIT_COLLECTOR_MAX_CODES ?? 200_000),
  );
  app.listen(Number(process.env.HIT_COLLECTOR_PORT ?? 3001));
}

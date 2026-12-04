import type { Request, RequestHandler } from 'express';
import type { ServerResponse } from 'node:http';
import { performance } from 'node:perf_hooks';
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';
import type { HitBatcher } from './hitBatcher';

export const metricsRegistry = new Registry();

metricsRegistry.setDefaultLabels({
  service: 'url-shortener',
});

collectDefaultMetrics({
  register: metricsRegistry,
  eventLoopMonitoringPrecision: 10,
});

const httpRequestDuration = new Histogram({
  name: 'http_request_duration_seconds',
  help: 'Duration of HTTP requests in seconds',
  labelNames: ['method', 'route', 'status_code'] as const,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [metricsRegistry],
});

const httpRequestsTotal = new Counter({
  name: 'http_requests_total',
  help: 'Total number of HTTP requests',
  labelNames: ['method', 'route', 'status_code'] as const,
  registers: [metricsRegistry],
});

const storeOperationDuration = new Histogram({
  name: 'store_operation_duration_seconds',
  help: 'Duration of store operations',
  labelNames: ['operation', 'status'] as const,
  buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  registers: [metricsRegistry],
});

const storeOperationTotal = new Counter({
  name: 'store_operation_total',
  help: 'Total number of store operations',
  labelNames: ['operation', 'status'] as const,
  registers: [metricsRegistry],
});

const uniqueCodeAttempts = new Histogram({
  name: 'store_generate_unique_code_attempts',
  help: 'Number of attempts needed to generate a unique short code',
  buckets: [1, 2, 3, 5, 10, 20],
  registers: [metricsRegistry],
});

const getRouteLabel = (req: Request): string => {
  if (typeof req.route?.path === 'string') {
    return `${req.baseUrl || ''}${req.route.path}` || req.route.path;
  }

  return 'unmatched';
};

export const prometheusMiddleware: RequestHandler = (req, res, next) => {
  if (req.path === '/metrics') {
    return next();
  }

  const endTimer = httpRequestDuration.startTimer();

  res.on('finish', () => {
    const labels = {
      method: req.method,
      route: getRouteLabel(req),
      status_code: String(res.statusCode),
    };

    httpRequestsTotal.inc(labels);
    endTimer(labels);
  });

  next();
};

const cachedRedirectLabels = { method: 'GET', route: '/r/:code', status_code: '302' } as const;

export const observeCachedRedirect = (res: ServerResponse): void => {
  const start = performance.now();
  res.once('finish', () => {
    httpRequestsTotal.inc(cachedRedirectLabels);
    httpRequestDuration.observe(cachedRedirectLabels, (performance.now() - start) / 1000);
  });
};

export const metricsHandler: RequestHandler = async (_req, res, next) => {
  try {
    res.setHeader('Content-Type', metricsRegistry.contentType);
    res.end(await metricsRegistry.metrics());
  } catch (error) {
    next(error);
  }
};

export const observeStoreOperation = async <T>(
  operation: string,
  fn: () => Promise<T>,
): Promise<T> => {
  const endTimer = storeOperationDuration.startTimer();

  try {
    const result = await fn();
    const labels = { operation, status: 'success' } as const;
    storeOperationTotal.inc(labels);
    endTimer(labels);
    return result;
  } catch (error) {
    const labels = { operation, status: 'error' } as const;
    storeOperationTotal.inc(labels);
    endTimer(labels);
    throw error;
  }
};

export const observeStoreOperationSync = <T>(operation: string, fn: () => T): T => {
  const start = performance.now();
  try {
    const result = fn();
    const labels = { operation, status: 'success' } as const;
    storeOperationTotal.inc(labels);
    storeOperationDuration.observe(labels, (performance.now() - start) / 1000);
    return result;
  } catch (error) {
    const labels = { operation, status: 'error' } as const;
    storeOperationTotal.inc(labels);
    storeOperationDuration.observe(labels, (performance.now() - start) / 1000);
    throw error;
  }
};

export const observeUniqueCodeAttempts = (attempts: number): void => {
  uniqueCodeAttempts.observe(attempts);
};

export const registerHitBatcherMetrics = (batcher: HitBatcher): void => {
  for (const [key, name, help] of [
    ['sent', 'hit_count_sent_total', 'Clicks confirmed accepted by the collector'],
    ['dropped', 'hit_count_dropped_total', 'Clicks dropped by pending or collector capacity'],
    ['unconfirmed', 'hit_count_unconfirmed_total', 'Clicks sent without a confirmed receipt'],
  ] as const) {
    new Counter({
      name,
      help,
      registers: [metricsRegistry],
      collect() {
        this.reset();
        this.inc(batcher.stats[key]);
      },
    });
  }
  for (const [key, name, help] of [
    ['pending', 'hit_count_pending', 'Clicks waiting to be sent'],
    ['inFlight', 'hit_count_in_flight', 'Clicks in the current batch'],
  ] as const) {
    new Gauge({
      name,
      help,
      registers: [metricsRegistry],
      collect() {
        this.set(batcher.stats[key]);
      },
    });
  }
};

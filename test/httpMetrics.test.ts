import test from 'node:test';
import assert from 'node:assert/strict';
import { Counter, Histogram, Registry } from 'prom-client';
import { createHttpMetrics } from '../src/httpMetrics';

test('cached redirect metrics merge exactly with ordinary Prometheus series on repeated scrapes', async () => {
  const candidate = new Registry();
  const reference = new Registry();
  const m = createHttpMetrics(candidate);
  const keys = ['method', 'route', 'status_code'] as const;
  const c = new Counter({
    name: 'http_requests_total',
    help: 'Total number of HTTP requests',
    labelNames: keys,
    registers: [reference],
  });
  const h = new Histogram({
    name: 'http_request_duration_seconds',
    help: 'Duration of HTTP requests in seconds',
    labelNames: keys,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [reference],
  });
  const redirect = { method: 'GET', route: '/r/:code', status_code: '302' } as const;
  const other = { method: 'POST', route: '/shorten', status_code: '201' } as const;
  for (const ms of [0, 4.999, 5, 5.001, 10, 25, 100, 10001]) {
    m.recordCachedDuration(ms);
    c.inc(redirect);
    h.observe(redirect, ms / 1000);
  }
  for (const label of [redirect, other]) {
    m.total.inc(label);
    m.duration.observe(label, 0.042);
    c.inc(label);
    h.observe(label, 0.042);
  }
  const normalize = async (registry: Registry) => {
    const result = await registry.getMetricsAsJSON();
    return Object.fromEntries(
      result.flatMap((metric) =>
        metric.values.map((row) => {
          const info = row as typeof row & { metricName?: string };
          return [
            `${info.metricName ?? metric.name}:${JSON.stringify(Object.entries(row.labels).sort())}`,
            row.value,
          ];
        }),
      ),
    );
  };
  for (let i = 0; i < 3; i++) {
    const a = await normalize(candidate),
      b = await normalize(reference);
    assert.deepEqual(Object.keys(a).sort(), Object.keys(b).sort());
    for (const k of Object.keys(b)) assert.ok(Math.abs(a[k] - b[k]) < 1e-10, `Metric ${k} differs`);
    const text = await candidate.metrics();
    assert.equal(
      text
        .split('\n')
        .filter(
          (line) => line.startsWith('http_requests_total{') && line.includes('route="/r/:code"'),
        ).length,
      1,
    );
  }
  candidate.resetMetrics();
  reference.resetMetrics();
  m.recordCachedDuration(2);
  c.inc(redirect);
  h.observe(redirect, 0.002);
  assert.deepEqual(await normalize(candidate), await normalize(reference));
});

import type { ServerResponse } from 'node:http';
import { performance } from 'node:perf_hooks';
import { Counter, Histogram, type Registry } from 'prom-client';

type HttpLabel = 'method' | 'route' | 'status_code';
type HistogramLabel = HttpLabel | 'le';
const labels = ['method', 'route', 'status_code'] as const;
const redirectLabels = { method: 'GET', route: '/r/:code', status_code: '302' } as const;
const buckets = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
const bucketMs = buckets.map((seconds) => seconds * 1000);
const durationConfig = {
  name: 'http_request_duration_seconds',
  help: 'Duration of HTTP requests in seconds',
  labelNames: labels,
  buckets,
};
const counterConfig = {
  name: 'http_requests_total',
  help: 'Total number of HTTP requests',
  labelNames: labels,
};

const isRedirect = (row: { labels: Partial<Record<HistogramLabel, string | number>> }) =>
  row.labels.method === redirectLabels.method &&
  row.labels.route === redirectLabels.route &&
  row.labels.status_code === redirectLabels.status_code;

// A fixed series can be updated without hashing label objects, allocating timer
// closures, or storing individual observations. The public scrape still contains
// the exact same cumulative bucket/count/sum series as the general instrumentation.
class RedirectSummary {
  counter = 0;
  count = 0;
  sumMs = 0;
  readonly bins = new Float64Array(buckets.length + 1);

  record(ms: number): void {
    this.counter++;
    this.count++;
    this.sumMs += ms;
    let index = 0;
    while (index < bucketMs.length && ms > bucketMs[index]) index++;
    this.bins[index]++;
  }

  resetHistogram(): void {
    this.count = 0;
    this.sumMs = 0;
    this.bins.fill(0);
  }
}

class RedirectCounter extends Counter<HttpLabel> {
  constructor(
    registry: Registry,
    private readonly summary: RedirectSummary,
  ) {
    super({ ...counterConfig, registers: [registry] });
  }

  override async get(): ReturnType<Counter<HttpLabel>['get']> {
    const result = await super.get();
    const count = this.summary.counter;
    if (!count) return result;
    let matched = false;
    const values = result.values.map((row) => {
      if (!isRedirect(row)) return row;
      matched = true;
      return { ...row, value: row.value + count };
    });
    if (!matched) values.push({ labels: redirectLabels, value: count });
    return { ...result, values };
  }

  override reset(): void {
    super.reset();
    // prom-client calls reset during its base constructor.
    if (this.summary) this.summary.counter = 0;
  }
}

// Use the ordinary Histogram's public get() API for non-hot routes. The adapter
// is a real registered Histogram and exports merged snapshots without mutating
// the ordinary histogram, relying on no private prom-client hash-map internals.
class RedirectHistogram extends Histogram<HistogramLabel> {
  constructor(
    registry: Registry,
    private readonly ordinary: Histogram<HistogramLabel>,
    private readonly summary: RedirectSummary,
  ) {
    super({ ...durationConfig, registers: [registry] });
  }

  override async get(): ReturnType<Histogram<HistogramLabel>['get']> {
    const result = await this.ordinary.get();
    const { count, sumMs, bins } = this.summary;
    if (!count) return result;
    const bucketName = `${durationConfig.name}_bucket`;
    const sumName = `${durationConfig.name}_sum`;
    const countName = `${durationConfig.name}_count`;
    type Value = (typeof result.values)[number];
    const key = (row: Value) => `${row.metricName}:${row.labels.le ?? ''}`;
    const additions = new Map<string, Value>();
    let cumulative = 0;
    for (let i = 0; i < buckets.length; i++) {
      cumulative += bins[i];
      const row = {
        metricName: bucketName,
        labels: { ...redirectLabels, le: buckets[i] },
        value: cumulative,
      };
      additions.set(key(row), row);
    }
    for (const row of [
      { metricName: bucketName, labels: { ...redirectLabels, le: '+Inf' }, value: count },
      { metricName: sumName, labels: redirectLabels, value: sumMs / 1000 },
      { metricName: countName, labels: redirectLabels, value: count },
    ])
      additions.set(key(row), row);

    const values = result.values.map((row) => {
      if (!isRedirect(row)) return row;
      const id = key(row);
      const addition = additions.get(id);
      if (!addition) return row;
      additions.delete(id);
      return { ...row, value: row.value + addition.value };
    });
    values.push(...additions.values());
    return { ...result, values };
  }

  // Registry prefers this method when present. get() already contains flattened
  // public labels, so the registry can serialize that snapshot directly.
  getForPromString(): ReturnType<Histogram<HistogramLabel>['get']> {
    return this.get();
  }

  override reset(): void {
    super.reset();
    this.ordinary?.reset();
    this.summary?.resetHistogram();
  }
}

export const createHttpMetrics = (registry: Registry) => {
  const summary = new RedirectSummary();
  const duration = new Histogram<HistogramLabel>({ ...durationConfig, registers: [] });
  const total = new RedirectCounter(registry, summary);
  new RedirectHistogram(registry, duration, summary);

  const startedAt = Symbol('cachedRedirectStartedAt');
  type TimedResponse = ServerResponse & { [startedAt]?: number };
  function finish(this: TimedResponse) {
    summary.record(performance.now() - this[startedAt]!);
  }
  const observeCached = (res: TimedResponse): void => {
    res[startedAt] = performance.now();
    res.on('finish', finish);
  };
  return {
    duration,
    total,
    observeCached,
    recordCachedDuration: (ms: number) => summary.record(ms),
  };
};

// Lab-only main-thread V8 profiler. The container receives SIGUSR2 to delimit the measured phase.
const inspector = require('node:inspector');
const fs = require('node:fs');
const { performance } = require('node:perf_hooks');
const { PrismaClient } = require('/app/node_modules/@prisma/client');
const { Histogram } = require('/app/node_modules/prom-client');
const { metricsRegistry } = require('/app/dist/metrics.js');
const engineDuration = new Histogram({
  name: 'lab_prisma_query_duration_seconds',
  help: 'Prisma engine query event duration (lab only)',
  labelNames: ['operation'],
  buckets: [.001, .002, .005, .01, .025, .05, .1, .25, .5, 1, 2, 5, 10],
  registers: [metricsRegistry],
});
const client = new PrismaClient({ log: [{ emit: 'event', level: 'query' }, 'warn', 'error'] });
client.$on('query', event => {
  const operation = /^\s*INSERT\b/i.test(event.query) ? 'insert'
    : /^\s*SELECT\b/i.test(event.query) ? 'select' : 'other';
  engineDuration.observe({ operation }, event.duration / 1000);
});
// The app's own singleton reuses this client. Never log parameters or query text.
globalThis.prisma = client;
const session = new inspector.Session();
let starting;
let active = false;
let done = false;
const post = (method, params = {}) => new Promise((resolve, reject) =>
  session.post(method, params, (err, result) => err ? reject(err) : resolve(result)));
process.on('SIGUSR2', () => {
  void (async () => {
    if (done) return;
    if (!active) {
      session.connect();
      await post('Profiler.enable');
      await post('Profiler.setSamplingInterval', { interval: 1000 });
      await post('Profiler.start');
      starting = { cpu: process.cpuUsage(), elu: performance.eventLoopUtilization(), time: performance.now() };
      active = true;
      fs.writeFileSync('/tmp/profile.started', 'ready');
    } else {
      const { profile } = await post('Profiler.stop');
      fs.writeFileSync('/tmp/profile.cpuprofile', JSON.stringify(profile));
      fs.writeFileSync('/tmp/profile.stats.json', JSON.stringify({
        elapsedMs: performance.now() - starting.time,
        cpuUsage: process.cpuUsage(starting.cpu),
        eventLoopUtilization: performance.eventLoopUtilization(starting.elu),
      }));
      fs.writeFileSync('/tmp/profile.done', 'ready');
      session.disconnect();
      done = true;
    }
  })().catch(err => { console.error('profiling error', err); process.exitCode = 1; });
});
require('/app/dist/index.js');

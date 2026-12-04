import test from 'node:test';
import assert from 'node:assert/strict';
import { HitBatcher, type HitDelta } from '../src/hitBatcher';

const entry = (code: string) => ({ code, pendingHits: 0 });
const accepted = (batch: HitDelta[]) => ({
  accepted: batch.reduce((sum, [, count]) => sum + count, 0),
  dropped: 0,
});

test('coalesces clicks, including entries evicted and recreated for the same code', async () => {
  const batches: HitDelta[][] = [];
  const worker = new HitBatcher(
    async (batch) => {
      batches.push(batch);
      return accepted(batch);
    },
    10,
    5000,
  );
  const old = entry('code1');
  worker.record(old);
  worker.record(old);
  worker.record(entry('code1'));
  worker.record(entry('code2'));
  await worker.flush();
  assert.deepEqual(batches, [
    [
      ['code1', 3],
      ['code2', 1],
    ],
  ]);
  assert.deepEqual(worker.stats, { pending: 0, sent: 4, dropped: 0, unconfirmed: 0, inFlight: 0 });
});

test('bounds pending entries and counts losses without blocking an existing entry', async () => {
  const worker = new HitBatcher(async (batch) => accepted(batch), 1, 5000);
  const current = entry('code1');
  worker.record(current);
  worker.record(entry('code2'));
  worker.record(current);
  await worker.flush();
  assert.equal(worker.stats.sent, 2);
  assert.equal(worker.stats.dropped, 1);
  assert.equal(worker.stats.pending, 0);
});

test('one in-flight batch does not erase clicks that arrive during the send', async () => {
  let complete!: () => void;
  const first = new Promise<void>((resolve) => {
    complete = resolve;
  });
  const batches: HitDelta[][] = [];
  const worker = new HitBatcher(
    async (batch) => {
      batches.push(batch);
      if (batches.length === 1) await first;
      return accepted(batch);
    },
    10,
    5000,
  );
  const current = entry('code1');
  worker.record(current);
  const flight = worker.flush();
  worker.record(current);
  assert.equal(worker.flush(), flight);
  complete();
  await flight;
  assert.equal(worker.stats.pending, 1);
  await worker.flush();
  assert.deepEqual(batches, [[['code1', 1]], [['code1', 1]]]);
  assert.equal(worker.stats.sent, 2);
});

test('limits each transport batch and does not replay an ambiguous failure', async () => {
  const batches: HitDelta[][] = [];
  const worker = new HitBatcher(
    async (batch) => {
      batches.push(batch);
      if (batches.length === 1) throw new Error('lost receipt');
      return accepted(batch);
    },
    2000,
    5000,
  );
  for (let i = 0; i < 1025; i++) worker.record(entry(String(i)));
  await worker.flush();
  assert.equal(worker.stats.unconfirmed, 1024);
  assert.equal(worker.stats.pending, 1);
  await worker.flush();
  assert.deepEqual(
    batches.map((batch) => batch.length),
    [1024, 1],
  );
  assert.equal(worker.stats.sent, 1);
});

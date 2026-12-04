import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHitCollector } from '../src/hitCollector';
import { createHttpHitSink } from '../src/hitBatcher';

test('collector authenticates, validates and bounds counts across batches', async () => {
  const server = createHitCollector('test-token', 2).listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const origin = `http://127.0.0.1:${address.port}`;
    const token = { authorization: 'Bearer test-token', 'content-type': 'application/json' };
    const send = createHttpHitSink(origin, 'test-token');
    assert.deepEqual(
      await send([
        ['code1', 3],
        ['code2', 2],
      ]),
      { accepted: 5, dropped: 0 },
    );
    assert.deepEqual(
      await send([
        ['code1', 4],
        ['code3', 7],
      ]),
      { accepted: 4, dropped: 7 },
    );
    const invalid = await fetch(`${origin}/batches`, {
      method: 'POST',
      headers: token,
      body: JSON.stringify([
        ['code1', 1],
        ['code2', -1],
      ]),
    });
    assert.equal(invalid.status, 400);
    assert.equal((await fetch(`${origin}/stats`)).status, 401);
    assert.deepEqual(await (await fetch(`${origin}/stats`, { headers: token })).json(), {
      total: 9,
      dropped: 7,
      codes: 2,
    });
    assert.deepEqual(await (await fetch(`${origin}/counts/code1`, { headers: token })).json(), {
      code: 'code1',
      hitCount: 7,
    });
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
});

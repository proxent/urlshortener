import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp, createHttpHandler, type AppStoreLike } from '../src/app';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { CachedShortenerStore } from '../src/cachedShortenerStore';
import { HitBatcher } from '../src/hitBatcher';
import type { RedirectTarget, ShortLink } from '../src/routes';

class TestStore implements AppStoreLike {
  constructor(private readonly isReady: boolean) {}

  async checkReadiness(): Promise<void> {
    if (!this.isReady) {
      throw new Error('database unavailable');
    }
  }

  async create(_originalUrl: string): Promise<ShortLink> {
    throw new Error('Not implemented');
  }

  async findRedirectTargetByCode(_code: string): Promise<RedirectTarget | null> {
    throw new Error('Not implemented');
  }

  async findByCode(_code: string): Promise<ShortLink | null> {
    throw new Error('Not implemented');
  }

  async incrementHit(_code: string): Promise<void> {
    throw new Error('Not implemented');
  }

  async getAll(): Promise<ShortLink[]> {
    throw new Error('Not implemented');
  }
}

type MockRes = {
  statusCode: number;
  bodyText?: string;
  headers: Record<string, string>;
  jsonBody?: unknown;
  end: (body?: string) => MockRes;
  setHeader: (name: string, value: string) => MockRes;
  status: (code: number) => MockRes;
  json: (body: unknown) => MockRes;
};

const createMockRes = (): MockRes => {
  const res: MockRes = {
    statusCode: 200,
    headers: {},
    end(body?: string) {
      res.bodyText = body;
      return res;
    },
    setHeader(name: string, value: string) {
      res.headers[name.toLowerCase()] = value;
      return res;
    },
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(body: unknown) {
      res.jsonBody = body;
      return res;
    },
  };

  return res;
};

const invokeAppRoute = async (
  store: AppStoreLike,
  path: string,
): Promise<MockRes> => {
  const app = createApp({ store });
  const layer = (app as unknown as {
    router: {
      stack: Array<{
        route?: {
          path: string;
          methods: Record<string, boolean>;
          stack: Array<{ handle: (req: unknown, res: MockRes, next: (err?: unknown) => void) => unknown }>;
        };
      }>;
    };
  }).router.stack.find((item) => item.route?.path === path && item.route.methods.get);

  assert.ok(layer?.route, `Route GET ${path} not found`);

  const res = createMockRes();

  for (const handler of layer.route.stack.map((entry) => entry.handle)) {
    await new Promise<void>((resolve, reject) => {
      let settled = false;

      const finish = (callback: () => void) => {
        if (settled) {
          return;
        }

        settled = true;
        callback();
      };

      const next = (err?: unknown) => {
        if (err) {
          finish(() => reject(err));
          return;
        }

        finish(resolve);
      };

      try {
        const maybePromise = handler({}, res, next);
        if (maybePromise && typeof (maybePromise as PromiseLike<unknown>).then === 'function') {
          (maybePromise as PromiseLike<unknown>).then(
            () => finish(resolve),
            (err) => finish(() => reject(err)),
          );
          return;
        }

        finish(resolve);
      } catch (err) {
        finish(() => reject(err));
      }
    });
  }

  return res;
};

test('GET /healthz returns 200 even when the store is not ready', async () => {
  const response = await invokeAppRoute(new TestStore(false), '/healthz');

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.jsonBody, { status: 'ok' });
});

test('GET /readyz returns 200 when the store is ready', async () => {
  const response = await invokeAppRoute(new TestStore(true), '/readyz');

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.jsonBody, { status: 'ready' });
});

test('GET /readyz returns 503 when the store is not ready', async () => {
  const response = await invokeAppRoute(new TestStore(false), '/readyz');

  assert.equal(response.statusCode, 503);
  assert.deepEqual(response.jsonBody, { status: 'not ready' });
});

test('GET /metrics exposes Prometheus metrics', async () => {
  const response = await invokeAppRoute(new TestStore(true), '/metrics');

  assert.equal(response.statusCode, 200);
  assert.match(response.headers['content-type'], /text\/plain/);
  assert.match(response.bodyText ?? '', /process_cpu_user_seconds_total/);
  assert.match(response.bodyText ?? '', /# TYPE http_request_duration_seconds histogram/);
});

test('native cached redirects keep Express encoding, Helmet headers, metrics and fallbacks', async () => {
  const code = 'Abcd_123';
  const originalUrl = 'https://example.com/한글?x=one two&y=%2F';
  const backing = new TestStore(true);
  backing.findRedirectTargetByCode = async (value) => value === code ? { code, originalUrl } : null;
  const batcher = new HitBatcher(async (batch) => ({ accepted: batch.reduce((n, [, count]) => n + count, 0), dropped: 0 }), 100, 5000);
  const store = new CachedShortenerStore(backing, 100, batcher);
  await store.findRedirectTargetByCode(code);
  const classic = createServer(createApp({ store })).listen(0, '127.0.0.1');
  const fast = createServer(createHttpHandler({ store })).listen(0, '127.0.0.1');
  try {
    await Promise.all([once(classic, 'listening'), once(fast, 'listening')]);
    const origin = (server: typeof fast) => {
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      return `http://127.0.0.1:${address.port}`;
    };
    const old = await fetch(`${origin(classic)}/r/${code}`, { redirect: 'manual' });
    const hot = await fetch(`${origin(fast)}/r/${code}`, { redirect: 'manual' });
    assert.equal(hot.status, 302);
    assert.equal(hot.headers.get('location'), old.headers.get('location'));
    assert.equal(await hot.text(), '');
    for (const [name, value] of old.headers) {
      if (name === 'date' || name === 'connection' || name === 'keep-alive') continue;
      assert.equal(hot.headers.get(name), value, `Header ${name}`);
    }
    for (const suffix of [`${code}?a=1`, `${code}/`, '%41bcd_123']) {
      const response = await fetch(`${origin(fast)}/r/${suffix}`, { redirect: 'manual' });
      assert.equal(response.status, 302);
      assert.equal(response.headers.get('location'), old.headers.get('location'));
    }
    const head = await fetch(`${origin(fast)}/r/${code}`, { method: 'HEAD', redirect: 'manual' });
    assert.equal(head.status, 302);
    assert.equal((await fetch(`${origin(fast)}/r/12345678`, { redirect: 'manual' })).status, 404);
    const bad = await fetch(`${origin(fast)}/shorten`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: 'not-a-url' }) });
    assert.equal(bad.status, 400);
    assert.ok(bad.headers.get('ratelimit-limit'));
    assert.equal(batcher.stats.pending, 6);
    const metrics = await (await fetch(`${origin(fast)}/metrics`)).text();
    assert.match(metrics, /http_requests_total\{method="GET",route="\/r\/:code",status_code="302"[^\n]*\} 5(?:\n|$)/);
    const prepared = store.resolveCachedRedirect?.(code);
    assert.ok(prepared?.responseHeaders, 'the static header path must really be active');
    const oldHeaders = prepared.responseHeaders;
    const changed = 'https://example.com/updated%20path';
    backing.findByCode = async () => ({ id: 1, code, originalUrl: changed, createdAt: new Date(), hitCount: 0 });
    await store.findByCode(code);
    assert.equal(prepared.responseHeaders, undefined, 'refresh invalidates the wire header template');
    const refreshed = await fetch(`${origin(fast)}/r/${code}`, { redirect: 'manual', headers: { connection: 'close' } });
    assert.equal(refreshed.headers.get('location'), changed);
    assert.notEqual(prepared.responseHeaders, oldHeaders);
  } finally {
    classic.closeAllConnections();
    fast.closeAllConnections();
    await Promise.all([new Promise<void>(resolve => classic.close(() => resolve())), new Promise<void>(resolve => fast.close(() => resolve()))]);
  }
});

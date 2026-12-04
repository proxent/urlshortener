import test from 'node:test';
import assert from 'node:assert/strict';
import { CachedShortenerStore } from '../src/cachedShortenerStore';
import { HitBatcher, type HitDelta } from '../src/hitBatcher';
import type { AppStoreLike } from '../src/app';
import type { RedirectTarget, ShortLink } from '../src/routes';

const buildLink = (code: string, originalUrl = `https://example.com/${code}`): ShortLink => ({
  id: Number(code.replace(/\D/g, '')) || 1,
  originalUrl,
  code,
  createdAt: new Date(),
  hitCount: 0,
});

class CountingStore implements AppStoreLike {
  public findCalls = 0;

  constructor(private readonly links = new Map<string, ShortLink>()) {}

  async checkReadiness(): Promise<void> {}

  async create(originalUrl: string): Promise<ShortLink> {
    const link = buildLink(`code${this.links.size + 1}`, originalUrl);
    this.links.set(link.code, link);
    return link;
  }

  async findByCode(code: string): Promise<ShortLink | null> {
    this.findCalls += 1;
    return this.links.get(code) ?? null;
  }

  async findRedirectTargetByCode(code: string): Promise<RedirectTarget | null> {
    this.findCalls += 1;
    const link = this.links.get(code);
    if (!link) {
      return null;
    }

    return {
      code: link.code,
      originalUrl: link.originalUrl,
    };
  }

  async incrementHit(code: string): Promise<void> {
    const link = this.links.get(code);
    if (link) {
      link.hitCount += 1;
    }
  }

  async getAll(): Promise<ShortLink[]> {
    return [...this.links.values()];
  }
}

test('findRedirectTargetByCode returns cached targets without hitting the backing store twice', async () => {
  const backingStore = new CountingStore(new Map([['code1', buildLink('code1')]]));
  const store = new CachedShortenerStore(backingStore, 100);

  const first = await store.findRedirectTargetByCode('code1');
  const second = await store.findRedirectTargetByCode('code1');

  assert.ok(first);
  assert.ok(second);
  assert.equal(backingStore.findCalls, 1);
  assert.equal(second.originalUrl, 'https://example.com/code1');
});

test('create warms the redirect cache for the new short code', async () => {
  const backingStore = new CountingStore();
  const store = new CachedShortenerStore(backingStore, 100);

  const created = await store.create('https://example.com/docs');
  const fetched = await store.findRedirectTargetByCode(created.code);

  assert.ok(fetched);
  assert.equal(fetched.code, created.code);
  assert.equal(backingStore.findCalls, 0);
});

test('cache evicts the oldest entry when max entries is exceeded', async () => {
  const backingStore = new CountingStore(
    new Map([
      ['code1', buildLink('code1')],
      ['code2', buildLink('code2')],
      ['code3', buildLink('code3')],
    ]),
  );
  const store = new CachedShortenerStore(backingStore, 2);

  await store.findRedirectTargetByCode('code1');
  await store.findRedirectTargetByCode('code2');
  await store.findRedirectTargetByCode('code3');
  await store.findRedirectTargetByCode('code2');
  await store.findRedirectTargetByCode('code1');

  assert.equal(backingStore.findCalls, 4);
});

test('counted redirect is synchronous on cache hits and survives cache eviction without DB updates', async () => {
  const backing = new CountingStore(new Map([['code1', buildLink('code1')], ['code2', buildLink('code2')]]));
  const batches: HitDelta[][] = [];
  const batcher = new HitBatcher(async (batch) => {
    batches.push(batch);
    return { accepted: batch.reduce((n, [, count]) => n + count, 0), dropped: 0 };
  }, 10, 5000);
  const store = new CachedShortenerStore(backing, 1, batcher);
  assert.ok(store.resolveRedirect);
  await store.resolveRedirect('code1');
  assert.ok(!(store.resolveRedirect('code1') instanceof Promise));
  await store.resolveRedirect('code2');
  await store.resolveRedirect('code1');
  assert.equal(await store.resolveRedirect('unknown'), null);
  await batcher.flush();
  assert.deepEqual(batches, [[['code1', 3], ['code2', 1]]]);
  assert.equal((await backing.findByCode('code1'))?.hitCount, 0);
});

test('concurrent misses coalesce the database query without losing individual counts', async () => {
  const backing = new CountingStore(new Map([['Abcd_123', buildLink('Abcd_123')]]));
  const batcher = new HitBatcher(async (batch) => ({ accepted: batch.reduce((n, [, count]) => n + count, 0), dropped: 0 }), 100, 5000);
  const store = new CachedShortenerStore(backing, 100, batcher);
  const results = await Promise.all(Array.from({ length: 20 }, () => store.resolveRedirect?.('Abcd_123')));
  assert.ok(results.every((target) => target?.code === 'Abcd_123'));
  assert.equal(backing.findCalls, 1);
  assert.equal(batcher.stats.pending, 20);
  await batcher.flush();
  assert.equal(batcher.stats.sent, 20);
});

test('linked cache recency matches a reference exact LRU over repeated evictions', async () => {
  const keys = Array.from({ length: 40 }, (_, i) => `code${i}`);
  const backing = new CountingStore(new Map(keys.map(code => [code, buildLink(code)])));
  const store = new CachedShortenerStore(backing, 7);
  const expected = new Map<string, true>();
  let misses = 0;
  let random = 0xdeadbeef;
  for (let i=0; i<1000; i++) {
    random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
    const code = keys[random % keys.length];
    if (!expected.has(code)) misses++;
    expected.delete(code); expected.set(code, true);
    if (expected.size > 7) expected.delete(expected.keys().next().value!);
    assert.equal((await store.findRedirectTargetByCode(code))?.code, code);
    assert.equal(backing.findCalls, misses);
  }
});

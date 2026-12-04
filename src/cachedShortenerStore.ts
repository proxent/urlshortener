import encodeUrl from 'encodeurl';
import type { AppStoreLike } from './app';
import type { CachedRedirectTarget, RedirectTarget, ShortLink } from './routes';
import type { HitBatcher, HitCounterEntry } from './hitBatcher';

interface CachedTarget extends HitCounterEntry {
  target: CachedRedirectTarget;
  previous?: CachedTarget;
  next?: CachedTarget;
}

export class CachedShortenerStore implements AppStoreLike {
  private readonly redirectCache = new Map<string, CachedTarget>();
  private oldest?: CachedTarget;
  private newest?: CachedTarget;
  private readonly pendingLookups = new Map<string, Promise<CachedTarget | null>>();
  readonly resolveRedirect?: (
    code: string,
  ) => RedirectTarget | null | Promise<RedirectTarget | null>;
  readonly resolveCachedRedirect?: (code: string) => CachedRedirectTarget | undefined;

  constructor(
    private readonly store: AppStoreLike,
    private readonly maxEntries: number,
    batcher?: HitBatcher,
  ) {
    if (batcher) {
      this.resolveCachedRedirect = (code) => {
        const cached = this.findCached(code);
        if (!cached) return undefined;
        batcher.record(cached);
        return cached.target;
      };
      this.resolveRedirect = (code) => {
        const cached = this.findCached(code);
        if (cached) {
          batcher.record(cached);
          return cached.target;
        }
        return this.loadRedirectTarget(code).then((entry) => {
          if (entry) batcher.record(entry);
          return entry?.target ?? null;
        });
      };
    }
  }

  async checkReadiness(): Promise<void> {
    await this.store.checkReadiness();
  }

  async create(originalUrl: string): Promise<ShortLink> {
    const link = await this.store.create(originalUrl);
    this.cacheRedirectTarget(link);
    return link;
  }

  async findRedirectTargetByCode(code: string): Promise<RedirectTarget | null> {
    const cached = this.findCached(code);
    if (cached) return cached.target;
    return (await this.loadRedirectTarget(code))?.target ?? null;
  }

  private findCached(code: string): CachedTarget | undefined {
    const cached = this.redirectCache.get(code);
    if (cached) this.touch(cached);
    return cached;
  }

  // Maintain exact LRU with one map lookup and pointer updates. Re-inserting a Map
  // entry on every click creates tombstones and periodically rebuilds its hash table.
  private unlink(entry: CachedTarget): void {
    if (entry.previous) entry.previous.next = entry.next;
    else this.oldest = entry.next;
    if (entry.next) entry.next.previous = entry.previous;
    else this.newest = entry.previous;
    entry.previous = undefined;
    entry.next = undefined;
  }

  private append(entry: CachedTarget): void {
    entry.previous = this.newest;
    if (this.newest) this.newest.next = entry;
    else this.oldest = entry;
    this.newest = entry;
  }

  private touch(entry: CachedTarget): void {
    if (entry === this.newest) return;
    this.unlink(entry);
    this.append(entry);
  }

  private async loadRedirectTarget(code: string): Promise<CachedTarget | null> {
    const pending = this.pendingLookups.get(code);
    if (pending) return pending;
    const lookup = this.store
      .findRedirectTargetByCode(code)
      .then((target) => (target ? this.cacheRedirectTarget(target) : null));
    if (this.pendingLookups.size >= this.maxEntries) return lookup;
    this.pendingLookups.set(code, lookup);
    try {
      return await lookup;
    } finally {
      this.pendingLookups.delete(code);
    }
  }

  async findByCode(code: string): Promise<ShortLink | null> {
    const link = await this.store.findByCode(code);
    if (link) {
      this.cacheRedirectTarget(link);
    }

    return link;
  }

  async incrementHit(code: string): Promise<void> {
    await this.store.incrementHit(code);
  }

  async getAll(): Promise<ShortLink[]> {
    return this.store.getAll();
  }

  private cacheRedirectTarget(target: RedirectTarget): CachedTarget {
    const existing = this.redirectCache.get(target.code);
    if (existing) {
      if (existing.target.originalUrl !== target.originalUrl) {
        existing.target.originalUrl = target.originalUrl;
        existing.target.location = encodeUrl(target.originalUrl);
        existing.target.responseHeaders = undefined;
      }
      this.touch(existing);
      return existing;
    }
    const entry: CachedTarget = {
      code: target.code,
      target: {
        code: target.code,
        originalUrl: target.originalUrl,
        location: encodeUrl(target.originalUrl),
        responseHeaders: undefined,
      },
      pendingHits: 0,
      nextDirty: undefined,
      previous: undefined,
      next: undefined,
    };
    this.redirectCache.set(target.code, entry);
    this.append(entry);
    if (this.redirectCache.size > this.maxEntries && this.oldest) {
      const evicted = this.oldest;
      this.unlink(evicted);
      this.redirectCache.delete(evicted.code);
    }
    return entry;
  }
}

import encodeUrl from 'encodeurl';
import type { AppStoreLike } from './app';
import type { CachedRedirectTarget, RedirectTarget, ShortLink } from './routes';
import type { HitBatcher, HitCounterEntry } from './hitBatcher';

interface CachedTarget extends HitCounterEntry {
  target: CachedRedirectTarget;
}

export class CachedShortenerStore implements AppStoreLike {
  private readonly redirectCache = new Map<string, CachedTarget>();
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
    if (cached) {
      this.redirectCache.delete(code);
      this.redirectCache.set(code, cached);
    }
    return cached;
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
    const entry = this.redirectCache.get(target.code) ?? {
      code: target.code,
      target: {
        code: target.code,
        originalUrl: target.originalUrl,
        location: encodeUrl(target.originalUrl),
      },
      pendingHits: 0,
    };
    if (entry.target.originalUrl !== target.originalUrl) {
      entry.target.originalUrl = target.originalUrl;
      entry.target.location = encodeUrl(target.originalUrl);
    }
    this.redirectCache.delete(target.code);
    this.redirectCache.set(target.code, entry);

    if (this.redirectCache.size <= this.maxEntries) {
      return entry;
    }

    const oldestCode = this.redirectCache.keys().next().value;
    if (oldestCode) {
      this.redirectCache.delete(oldestCode);
    }
    return entry;
  }
}

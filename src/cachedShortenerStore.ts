import type { AppStoreLike } from './app';
import type { RedirectTarget, ShortLink } from './routes';
import type { HitBatcher, HitCounterEntry } from './hitBatcher';

interface CachedTarget extends HitCounterEntry {
  target: RedirectTarget;
}

export class CachedShortenerStore implements AppStoreLike {
  private readonly redirectCache = new Map<string, CachedTarget>();
  readonly resolveRedirect?: (
    code: string,
  ) => RedirectTarget | null | Promise<RedirectTarget | null>;

  constructor(
    private readonly store: AppStoreLike,
    private readonly maxEntries: number,
    batcher?: HitBatcher,
  ) {
    if (batcher) {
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
    const redirectTarget = await this.store.findRedirectTargetByCode(code);
    return redirectTarget ? this.cacheRedirectTarget(redirectTarget) : null;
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
      target: { code: target.code, originalUrl: target.originalUrl },
      pendingHits: 0,
    };
    entry.target.originalUrl = target.originalUrl;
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

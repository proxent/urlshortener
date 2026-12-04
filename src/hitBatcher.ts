export type HitDelta = [code: string, count: number];

export interface HitCounterEntry {
  code: string;
  pendingHits: number;
  nextDirty?: HitCounterEntry;
}

export interface HitBatchResult {
  accepted: number;
  dropped: number;
}

export type HitSink = (batch: HitDelta[]) => Promise<HitBatchResult>;

export const MAX_HIT_BATCH_ENTRIES = 1024;

export class HitBatcher {
  private head?: HitCounterEntry;
  private tail?: HitCounterEntry;
  private dirtySize = 0;
  private inFlight: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  readonly stats = { pending: 0, sent: 0, dropped: 0, unconfirmed: 0, inFlight: 0 };

  constructor(
    private readonly sink: HitSink,
    private readonly maxPendingEntries: number,
    private readonly intervalMs: number,
  ) {
    if (!Number.isSafeInteger(maxPendingEntries) || maxPendingEntries < 1) {
      throw new Error('Invalid hit counter capacity');
    }
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 1 || intervalMs > 2_147_483_647) {
      throw new Error('Invalid hit flush interval');
    }
  }

  record(entry: HitCounterEntry): void {
    if (entry.pendingHits === 0) {
      if (this.dirtySize >= this.maxPendingEntries) {
        this.stats.dropped += 1;
        return;
      }
      // pendingHits is already the membership flag: an intrusive FIFO avoids
      // hashing the same cache entry a second time in a separate Set.
      if (this.tail) this.tail.nextDirty = entry;
      else this.head = entry;
      this.tail = entry;
      this.dirtySize++;
    }
    entry.pendingHits += 1;
    this.stats.pending += 1;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.flush();
    }, this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  flush(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    const task = this.drain().finally(() => {
      this.inFlight = null;
    });
    this.inFlight = task;
    return task;
  }

  private async drain(): Promise<void> {
    // Bound each flush to the entries pending when it started.
    let remaining = this.dirtySize;
    while (remaining > 0 && this.dirtySize > 0) {
      const deltas = new Map<string, number>();
      let clicks = 0;
      const taken = Math.min(remaining, this.dirtySize, MAX_HIT_BATCH_ENTRIES);
      for (let i = 0; i < taken; i++) {
        const entry = this.head!;
        this.head = entry.nextDirty;
        entry.nextDirty = undefined;
        this.dirtySize--;
        const count = entry.pendingHits;
        deltas.set(entry.code, (deltas.get(entry.code) ?? 0) + count);
        clicks += count;
        entry.pendingHits = 0;
      }
      if (!this.head) this.tail = undefined;
      remaining -= taken;
      this.stats.pending -= clicks;
      this.stats.inFlight = clicks;
      try {
        const receipt = await this.sink([...deltas]);
        if (
          !Number.isSafeInteger(receipt.accepted) ||
          receipt.accepted < 0 ||
          !Number.isSafeInteger(receipt.dropped) ||
          receipt.dropped < 0 ||
          receipt.accepted + receipt.dropped !== clicks
        ) {
          throw new Error('Invalid hit collector receipt');
        }
        this.stats.sent += receipt.accepted;
        this.stats.dropped += receipt.dropped;
      } catch {
        // A timeout may occur after the collector accepted a batch. Do not replay it.
        this.stats.unconfirmed += clicks;
        break;
      } finally {
        this.stats.inFlight = 0;
      }
    }
  }
}

export const createHttpHitSink = (baseUrl: string, token: string): HitSink => {
  const endpoint = new URL('/batches', baseUrl);
  if (!['http:', 'https:'].includes(endpoint.protocol) || !token) {
    throw new Error('Invalid hit collector configuration');
  }
  return async (batch) => {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(batch),
      redirect: 'error',
      signal: AbortSignal.timeout(2000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('Hit collector rejected the batch');
    }
    return (await response.json()) as HitBatchResult;
  };
};

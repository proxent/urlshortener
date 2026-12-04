import { createApp } from './app';
import { CachedShortenerStore } from './cachedShortenerStore';
import { shortenerStore } from './shortenerStore';
import { config } from './config';
import { HitBatcher, createHttpHitSink } from './hitBatcher';
import { registerHitBatcherMetrics } from './metrics';

const batcher =
  config.HIT_COLLECTOR_URL && config.HIT_COLLECTOR_TOKEN
    ? new HitBatcher(
        createHttpHitSink(config.HIT_COLLECTOR_URL, config.HIT_COLLECTOR_TOKEN),
        config.HIT_MAX_PENDING_ENTRIES,
        config.HIT_FLUSH_INTERVAL_MS,
      )
    : undefined;
if (batcher) {
  registerHitBatcherMetrics(batcher);
  batcher.start();
}

const app = createApp({
  store: new CachedShortenerStore(shortenerStore, config.REDIRECT_CACHE_MAX_ENTRIES, batcher),
});

const server = app.listen(config.PORT, () => {
  console.log(`🚀 Server running on ${config.BASE_URL || `http://localhost:${config.PORT}`}`);
});

server.keepAliveTimeout = 60_000;
server.headersTimeout = 65_000;

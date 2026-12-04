import path from 'path';
import { IncomingMessage, ServerResponse, type RequestListener } from 'node:http';
import { Socket } from 'node:net';
import express from 'express';
import helmet from 'helmet';
import { config } from './config';
import { createRouter, type ShortenerStoreLike } from './routes';
import { shortenRateLimiter } from './middleware/rateLimit';
import { errorHandler } from './middleware/errorHandler';
import { metricsHandler, observeCachedRedirect, prometheusMiddleware } from './metrics';

export interface AppStoreLike extends ShortenerStoreLike {
  checkReadiness(): Promise<void>;
}

export interface AppDeps {
  store: AppStoreLike;
}

export const createApp = ({ store }: AppDeps) => {
  const app = express();
  const publicDir = path.join(__dirname, '../public');

  if (config.TRUST_PROXY !== undefined) {
    app.set('trust proxy', config.TRUST_PROXY);
  }

  app.use(helmet());
  app.get('/metrics', metricsHandler);

  app.get('/healthz', (_req, res) => {
    res.status(200).json({ status: 'ok' });
  });

  app.get('/readyz', async (_req, res) => {
    try {
      await store.checkReadiness();
      return res.status(200).json({ status: 'ready' });
    } catch (err) {
      console.error('[GET /readyz] error:', err);
      return res.status(503).json({ status: 'not ready' });
    }
  });

  app.get('/', (_req, res) => {
    res.sendFile(path.join(publicDir, 'index.html'));
  });

  app.get('/app.js', (_req, res) => {
    res.sendFile(path.join(publicDir, 'app.js'));
  });

  app.use('/shorten', express.json());
  app.use(prometheusMiddleware);

  app.use('/', createRouter({ store, shortenRateLimiter }));
  app.use(errorHandler);

  return app;
};

// The generated eight-character codes have an intentionally narrow fast path.
// All misses, alternate paths, methods and malformed/encoded codes still use Express.
const generatedCode = /^[A-Za-z0-9_-]{8}$/;

// Helmet's uncustomized policy is static: no per-request CSP nonces or callbacks.
// Derive the wire values from Helmet itself, never from a manually copied list.
// If a future policy does anything unexpected, retain the normal middleware path.
const snapshotDefaultSecurityHeaders = (
  security: ReturnType<typeof helmet>,
): string[] | undefined => {
  if (
    Object.values(helmet.contentSecurityPolicy.getDefaultDirectives()).some((values) =>
      Array.from(values).some((value) => typeof value !== 'string'),
    )
  )
    return undefined;
  const socket = new Socket();
  try {
    const request = new IncomingMessage(socket);
    const response = new ServerResponse(request);
    let completed = false;
    security(request, response, (error) => {
      completed = !error;
    });
    if (!completed) return undefined;
    const pairs: string[] = [];
    for (const [name, value] of Object.entries(response.getHeaders())) {
      if (typeof value !== 'string') return undefined;
      pairs.push(name, value);
    }
    return pairs.length > 0 ? pairs : undefined;
  } catch {
    return undefined;
  } finally {
    socket.destroy();
  }
};

export const createHttpHandler = ({ store }: AppDeps): RequestListener => {
  const app = createApp({ store });
  const lookup = store.resolveCachedRedirect?.bind(store);
  if (!lookup) return app;
  const security = helmet();
  const staticSecurityHeaders = snapshotDefaultSecurityHeaders(security);
  return (req, res) => {
    const url = req.url;
    if (
      req.method === 'GET' &&
      url &&
      url.startsWith('/r/') &&
      (url.length === 11 || url.charCodeAt(11) === 63)
    ) {
      const code = url.slice(3, 11);
      if (generatedCode.test(code)) {
        const target = lookup(code);
        if (target) {
          if (staticSecurityHeaders) {
            // Cache the full header pair array per redirect target. Node owns framing,
            // Date, keepalive and socket backpressure via its normal ServerResponse.
            const headers = (target.responseHeaders ??= [
              ...staticSecurityHeaders,
              'location',
              target.location,
              'content-length',
              '0',
            ]);
            observeCachedRedirect(res);
            res.writeHead(302, headers);
            res.end();
            return;
          }
          // The very same Helmet defaults apply to the fast path as to Express.
          security(req, res, (error) => {
            if (error) {
              res.statusCode = 500;
              res.end();
              return;
            }
            observeCachedRedirect(res);
            res.statusCode = 302;
            res.setHeader('Location', target.location);
            res.end();
          });
          return;
        }
      }
    }
    app(req, res);
  };
};

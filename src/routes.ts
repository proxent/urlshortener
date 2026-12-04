import { Router, type RequestHandler, type Response } from 'express';
import { config } from './config';

export interface ShortLink {
  id: number;
  originalUrl: string;
  code: string;
  createdAt: Date;
  hitCount: number;
}

export interface RedirectTarget {
  code: string;
  originalUrl: string;
}

export interface CachedRedirectTarget extends RedirectTarget {
  location: string;
  responseHeaders?: string[];
}

export interface ShortenerStoreLike {
  create(originalUrl: string): Promise<ShortLink>;
  findRedirectTargetByCode(code: string): Promise<RedirectTarget | null>;
  findByCode(code: string): Promise<ShortLink | null>;
  incrementHit(code: string): Promise<void>;
  getAll(): Promise<ShortLink[]>;
  resolveRedirect?(code: string): RedirectTarget | null | Promise<RedirectTarget | null>;
  resolveCachedRedirect?(code: string): CachedRedirectTarget | undefined;
}

export interface RouterDeps {
  store: ShortenerStoreLike;
  shortenRateLimiter: RequestHandler;
}

const MAX_ORIGINAL_URL_LENGTH = 2048;
const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);

const isValidUrl = (value: string): boolean => {
  if (value.length > MAX_ORIGINAL_URL_LENGTH) {
    return false;
  }

  try {
    const parsed = new URL(value);
    return ALLOWED_PROTOCOLS.has(parsed.protocol);
  } catch {
    return false;
  }
};

export const createRouter = ({ store, shortenRateLimiter }: RouterDeps): Router => {
  const router = Router();

  router.post('/shorten', shortenRateLimiter, async (req, res) => {
    const { url } = req.body as { url?: string };

    if (!url || typeof url !== 'string') {
      return res.status(400).json({ error: 'The url field must be a string.' });
    }

    if (!isValidUrl(url)) {
      return res.status(400).json({ error: 'The provided value is not a valid URL.' });
    }

    try {
      const link = await store.create(url);

      const baseUrl = config.BASE_URL || `http://localhost:${config.PORT}`;
      const shortUrl = `${baseUrl}/r/${link.code}`;

      return res.status(201).json({
        id: link.id,
        originalUrl: link.originalUrl,
        code: link.code,
        shortUrl,
        createdAt: link.createdAt,
      });
    } catch (err) {
      console.error('[POST /shorten] error:', err);
      return res.status(500).json({ error: 'An internal server error occurred.' });
    }
  });

  const countedResolver = store.resolveRedirect?.bind(store);
  const resolve =
    countedResolver ??
    (async (code: string) => {
      const target = await store.findRedirectTargetByCode(code);
      if (target) {
        void store.incrementHit(code).catch((err) => {
          console.error('[GET /r/:code] incrementHit error:', err);
        });
      }
      return target;
    });
  const respond = (res: Response, target: RedirectTarget | null) => {
    if (!target) {
      return res.status(404).json({ error: 'No URL was found for the provided code.' });
    }
    if (countedResolver) {
      // Express's location() retains URL encoding. A redirect needs only status and Location.
      return res.status(302).location(target.originalUrl).end();
    }
    return res.redirect(302, target.originalUrl);
  };
  const redirectFailed = (res: Response, err: unknown) => {
    console.error('[GET /r/:code] error:', err);
    return res.status(500).json({ error: 'An internal server error occurred.' });
  };
  router.get('/r/:code', (req, res) => {
    try {
      const target = resolve(req.params.code);
      if (target instanceof Promise) {
        return target.then((value) => respond(res, value)).catch((err) => redirectFailed(res, err));
      }
      return respond(res, target);
    } catch (err) {
      return redirectFailed(res, err);
    }
  });

  // router.get('/links', async (_req, res) => {
  //   try {
  //     const links = await store.getAll();
  //     const baseUrl = config.BASE_URL || `http://localhost:${config.PORT}`;
  //
  //     const result = links.map((link) => ({
  //       id: link.id,
  //       originalUrl: link.originalUrl,
  //       code: link.code,
  //       shortUrl: `${baseUrl}/r/${link.code}`,
  //       createdAt: link.createdAt,
  //       hitCount: link.hitCount,
  //     }));
  //
  //     return res.json(result);
  //   } catch (err) {
  //     console.error('[GET /links] error:', err);
  //     return res.status(500).json({ error: 'An internal server error occurred.' });
  //   }
  // });

  return router;
};

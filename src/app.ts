import cors from 'cors';
import express, { type Application } from 'express';
import morgan from 'morgan';
import { env } from './config/env';
import { UPLOAD_DIR, UPLOAD_ROUTE } from './config/uploads';
import { bachsWebhook } from './controllers/payment.controller';
import { streamWebhook } from './controllers/tv.controller';
import { errorHandler, notFoundHandler } from './middleware/error';
import { serveSample } from './middleware/samples';
import { hasFrontendBuild, mountFrontend } from './middleware/unfurl';
import routes from './routes';
import { asyncHandler } from './utils/asyncHandler';

export function createApp(): Application {
  const app = express();

  /* Express announces itself in a header by default. It tells an attacker
     which exploit list to open and tells nobody else anything. */
  app.disable('x-powered-by');

  /*
   * Response headers, by hand rather than by dependency.
   *
   * These five are the ones that cost nothing and break nothing: refuse
   * MIME-sniffing, do not leak full URLs to other origins, refuse to be framed,
   * turn off device APIs the site never asks for, and — in production only,
   * where there is TLS to insist on — require HTTPS for a year.
   *
   * No Content-Security-Policy here on purpose. The frontend is served by
   * Vercel rather than by this process, so its CSP belongs in `vercel.json`
   * where the actual script origins are known; and a policy written blind
   * would break the consent-gated AdSense embed the first time somebody set
   * `VITE_ADSENSE_CLIENT`.
   */
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (env.isProduction) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });
  /* Decided up front: the root route needs to know, and it is registered
     before the mount happens. */
  const frontendMounted = hasFrontendBuild();

  /*
   * Behind a reverse proxy, `req.ip` is the proxy unless Express is told to
   * read X-Forwarded-For. The audit trail records that value, and an IP column
   * that says "the load balancer" for every entry is worse than no column at
   * all — it looks like real evidence and is not.
   *
   * Opt-in via TRUST_PROXY, because trusting the header unconditionally lets
   * any client spoof its own address when there is no proxy in front.
   */
  if (env.trustProxy) app.set('trust proxy', env.trustProxy);

  /*
   * CORS is load-bearing now that the frontend calls this API cross-origin.
   *
   * A rejected origin answers *without* the allow header rather than throwing.
   * Throwing sent the request to the error handler, which returned a 500 — so a
   * `CLIENT_ORIGIN` with a typo in it looked like the server had fallen over,
   * when the truthful report is the browser's own console saying the origin is
   * not allowed. Omitting the header produces exactly that, and leaves a
   * misconfiguration looking like a misconfiguration.
   */
  /*
   * GameID's public OAuth endpoints answer any origin. Other developers' games
   * call the token and userinfo endpoints from their own pages, and nothing
   * here uses cookies — credentials are a Bearer token or a client secret in
   * the request itself — so an open policy hands nobody any ambient authority.
   * Mounted before Deck's own CORS so a preflight from a stranger's origin is
   * answered here rather than turned away there.
   */
  app.use(
    '/api/gameid/oauth',
    cors({ origin: '*', methods: ['GET', 'POST', 'OPTIONS'], allowedHeaders: ['Authorization', 'Content-Type'] }),
  );

  app.use(
    cors({
      origin(origin, callback) {
        // Allow tools without an Origin header (curl, server-to-server).
        if (!origin || env.clientOrigins.includes(origin)) return callback(null, true);
        return callback(null, false);
      },
      credentials: true,
    }),
  );

  /*
   * Bachs signs `"{timestamp}.{raw body}"`, so the webhook must see the exact
   * bytes sent. It is registered before express.json() — once that has parsed
   * and discarded the buffer, the signature can never be recomputed.
   *
   * Register this URL in the Bachs developer portal with event source `all`,
   * so Connect events (sub-account capability changes) arrive here alongside
   * payments. Point it at the API host, not the Vercel domain: a proxy hop is
   * a chance for the bytes to change.
   */
  app.post(
    '/api/payments/bachs/webhook',
    express.raw({ type: '*/*', limit: '1mb' }),
    asyncHandler(bachsWebhook),
  );

  /* Cloudflare Stream signs the raw body too — same reason, same placement. */
  app.post(
    '/api/tv/stream/webhook',
    express.raw({ type: '*/*', limit: '1mb' }),
    asyncHandler(streamWebhook),
  );

  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: true }));

  if (!env.isProduction) {
    app.use(morgan('dev'));
  }

  /*
   * Only when this server is API-only. With a frontend mounted, `/` is the home
   * page — answering it with JSON would mean the site's own root served a blob
   * of API metadata to every visitor.
   */
  app.get('/', (_req, res, next) => {
    if (frontendMounted) return next();
    res.json({ success: true, data: { name: 'Deck API', version: '1.0.0', docs: '/api/health' } });
  });

  /*
   * Uploaded images. `nosniff` matters here: these are user-supplied files
   * served from our own origin, so the browser must never second-guess the
   * Content-Type we set. Filenames are content-addressed random UUIDs, so they
   * are safe to cache immutably.
   */
  app.use(
    UPLOAD_ROUTE,
    express.static(UPLOAD_DIR, {
      index: false,
      dotfiles: 'deny',
      maxAge: env.isProduction ? '1y' : 0,
      immutable: env.isProduction,
      setHeaders(res) {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'");
      },
    }),
  );

  /* Deck's sample games — see middleware/samples.ts for why they live here. */
  app.get('/samples/:name', asyncHandler(serveSample));

  app.use('/api', routes);

  /* Serves the built frontend when one is present, giving launch pages their
     own Open Graph tags. A no-op in development, where Vite serves the app. */
  mountFrontend(app);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

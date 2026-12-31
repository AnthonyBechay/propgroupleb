import express from 'express';
import compression from 'compression';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import rateLimit from 'express-rate-limit';
import cookieParser from 'cookie-parser';
import { prisma } from '@propgroup/db';
import passport from './config/passport.js';
import { checkAiAccess, isAiEnabled } from './config/ai.js';
import { errorHandler } from './utils/errors.js';
import { logger } from './utils/logger.js';
import { validateEnv } from './utils/validate-env.js';
import { ensureReferenceCodes } from './utils/reference.js';
import { normaliseCrmData } from './utils/crm-bootstrap.js';
import { makeDocumentsPrivate } from './utils/private-documents.js';
import { backfillCountryNames } from './utils/country-backfill.js';
import { startInstagramTokenRefresh } from './services/instagram-token.service.js';
import { startQuietSweep } from './services/auto-reply.service.js';
import { startFollowUpSweep } from './services/follow-up.service.js';
import { startContactsSync } from './services/google-contacts.service.js';
import { startCalendarSync } from './services/google-calendar.service.js';
import { startCallSweep } from './services/call-booking.service.js';

// Import routes
import authRoutes from './routes/auth.js';
import propertyRoutes from './routes/properties.js';
import buildingRoutes from './routes/buildings.js';
import unitRoutes from './routes/units.js';
import { touchPropertyAfterEdit } from './middleware/touch-listings.js';
import { adoptMediaAfterEdit } from './middleware/adopt-media.js';
import listingRoutes from './routes/listings.js';
import fxRateRoutes from './routes/fx-rates.js';
import cityMapRoutes from './routes/city-maps.js';
import userRoutes from './routes/users.js';
import favoriteRoutes from './routes/favorites.js';
import inquiryRoutes from './routes/inquiries.js';
import portfolioRoutes from './routes/portfolio.js';
import adminRoutes from './routes/admin.js';
import agentRoutes from './routes/agent.js';
import aiSeoRoutes from './routes/ai-seo.js';
import aiPropertyRoutes from './routes/ai-property.js';
import analyticsRoutes from './routes/analytics.js';
import contentRoutes from './routes/content.js';
import contactRoutes from './routes/contact.js';
import uploadRoutes from './routes/upload.js';
import shareRoutes from './routes/share.js';
import documentRoutes from './routes/documents.js';
import fileRoutes from './routes/files.js';
import locationGuideRoutes from './routes/location-guides.js';
import storefrontOrderRoutes from './routes/storefront-order.js';
import submissionRoutes from './routes/submissions.js';
import crmRoutes from './routes/crm.js';
import inboxRoutes from './routes/inbox.js';
import adsRoutes from './routes/ads.js';
import aiUsageRoutes from './routes/ai-usage.js';
import aiSettingsRoutes from './routes/ai-settings.js';
import calendarRoutes from './routes/calendar.js';
import googleRoutes from './routes/google.js';
import pipelineRoutes from './routes/pipeline.js';
import financeRoutes from './routes/finance.js';
import faqRoutes from './routes/faq.js';
import pushRoutes from './routes/push.js';
import webhookRoutes from './routes/webhooks.js';
import marketRoutes from './routes/markets.js';
import viewingAgreementRoutes from './routes/viewing-agreements.js';
import clientDocumentRoutes from './routes/client-documents.js';
import developerRoutes from './routes/developers.js';
import { privateFieldGuard } from './middleware/auth.js';
import { realClientIp } from './utils/client-ip.js';
import { trustedStorefront } from './utils/storefront.js';

const app = express();
const PORT = process.env.PORT || 3001;
const FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:3000';

// Trust proxy for reverse proxy deployments (Coolify/nginx)
app.set('trust proxy', 1);
// …and past Cloudflare to the visitor (utils/client-ip.ts). Before the
// logger and the rate limits, which both key on req.ip.
app.use(realClientIp);

// Flat query strings only. The default parser turns `?status[not]=x` into an
// object, and an object dropped into a Prisma `where` is a filter the caller
// wrote — the same class of bug as the reset-token bypass, on every list route.
app.set('query parser', 'simple');

// Security middleware
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    // Cloudflare handles HSTS at the edge. Helmet v7 enables HSTS by default,
    // which combined with Cloudflare's alt-svc header causes Chrome to lock
    // into QUIC aggressively and fail intermittently.
    strictTransportSecurity: false,
  })
);

// Gzip/brotli-equivalent compression — property lists and admin payloads are
// JSON-heavy and compress 3-5×. Placed before routes so every response passes
// through. `threshold: 1024` skips tiny bodies where framing overhead > win.
app.use(
  compression({
    threshold: 1024,
    // Allow clients to opt out via `x-no-compression` header (useful for
    // debugging raw bytes with curl).
    filter: (req, res) =>
      req.headers['x-no-compression'] ? false : compression.filter(req, res),
  })
);
// Request logging. The log is for things that happened, so a request only
// earns a line when it tells you something:
//   - anything that failed (4xx / 5xx)
//   - anything that changed data (POST / PUT / PATCH / DELETE)
//   - anything slow
// A successful read says nothing — and the CRM's screens poll every few
// seconds, which used to bury everything else under identical GET lines.
// Webhook deliveries are left to the handlers, which log what the message WAS
// rather than that a POST arrived.
const SLOW_MS = 2000;
// Bots trying /.env, /.git/config, phpinfo.php and the like — hundreds a visit,
// all 404, and they buried the chat lines in the log. They get one summary
// line an hour instead of a line each. Any other 404 (an old address Google
// still crawls, a deleted listing) is normal too: the storefront redirects the
// visitor, so it is counted in its own hourly line, not logged one by one.
const PROBE = /\.(env|git|svn|php|aws|ssh|pem|key|ya?ml|tfstate|tfvars|bak|old|swp)\b|proc\/self|\.\.|%2f|wp-|phpinfo|credentials|secrets?\.|service.?account|firebase|docker|terraform|@fs\//i;
let probes = 0;
const probeIps = new Map<string, number>();
setInterval(() => {
  if (probes === 0) return;
  const top = [...probeIps.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([ip, n]) => `${ip}×${n}`).join(' ');
  logger.info('Scanner probes refused in the last hour', { count: probes, top });
  probes = 0;
  probeIps.clear();
}, 60 * 60 * 1000).unref();
let misses = 0;
const missPaths = new Map<string, number>();
setInterval(() => {
  if (misses === 0) return;
  const top = [...missPaths.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([p, n]) => `${p}×${n}`).join(' ');
  logger.info('Not found in the last hour', { count: misses, top });
  misses = 0;
  missPaths.clear();
}, 60 * 60 * 1000).unref();
app.use(
  morgan(
    (tokens, req, res) => {
      const status = Number(tokens.status(req, res));
      // No status: the client hung up before any answer. The error handler
      // has already said so; a "status=NaN" line adds nothing.
      if (!Number.isFinite(status)) return null;
      const ms = Math.round(Number(tokens['response-time'](req, res)) || 0);
      const url = req.originalUrl ?? req.url;
      // No route at all under /api ("/api/shop/getKF") is a scanner too. A route
      // answering 404 (a deleted listing) is not. The logo lookup is on every
      // listing page and 404 only means "use the bundled logo".
      if (url.includes('/api/content/media/branding.logoUrl') && status === 404) return null;
      if (status === 404 && (!url.startsWith('/api/') || res.locals.noRoute || PROBE.test(url))) {
        probes += 1;
        probeIps.set(req.ip ?? '?', (probeIps.get(req.ip ?? '?') ?? 0) + 1);
        return null;
      }
      if (status === 404) {
        misses += 1;
        const path = url.split('?')[0].slice(0, 120);
        if (missPaths.size < 500 || missPaths.has(path)) missPaths.set(path, (missPaths.get(path) ?? 0) + 1);
        return null;
      }
      // Google's sign-in code travels in this address; it has no place in a log.
      const line = `${tokens.method(req, res)} ${url.startsWith('/api/google/callback') ? '/api/google/callback' : tokens.url(req, res)}`;
      const meta = { status, ms, ...(status >= 400 ? { ip: req.ip } : {}) };
      if (status >= 500) logger.error(line, undefined, meta);
      else if (status >= 400 || ms >= SLOW_MS) logger.warn(ms >= SLOW_MS && status < 400 ? `${line} (slow)` : line, meta);
      else logger.info(line, meta);
      // The logger has written the line; morgan itself prints nothing.
      return null;
    },
    {
      skip: (req, res) => {
        // originalUrl, not url: by the time the response finishes, a mounted
        // router has stripped its prefix from req.url ("/ycloud", not
        // "/api/webhooks/ycloud"), which is how every webhook delivery and read
        // receipt still got a line of its own.
        const url = req.originalUrl ?? req.url;
        if (url === '/health' || url === '/api/health') return true;
        if (res.statusCode >= 400) return false;
        if (req.method === 'OPTIONS') return true;
        if (url.startsWith('/api/webhooks/')) return true;
        // Marking a thread read is the inbox poll's shadow, not a real change.
        if (/^\/api\/crm\/inbox\/[^/]+\/read/.test(url)) return true;
        // Page-view beacons: one per visitor click, and the analytics screen counts them anyway.
        if (url.startsWith('/api/analytics/track')) return true;
        if (req.method === 'GET' || req.method === 'HEAD') {
          // Keep only the slow ones; response time is not known here, so let
          // the formatter decide by returning false for nothing else.
          const started = (req as express.Request & { _startAt?: [number, number] })._startAt;
          if (!started) return true;
          const [s, ns] = process.hrtime(started);
          return s * 1000 + ns / 1e6 < SLOW_MS;
        }
        return false;
      },
    }
  )
);
app.use(
  express.json({
    limit: '10mb',
    // Meta webhook signatures cover the exact bytes sent, which JSON.parse
    // throws away — stash them for the signature check.
    verify: (req, _res, buf) => {
      if (req.url?.startsWith('/api/webhooks/')) {
        (req as express.Request & { rawBody?: Buffer }).rawBody = Buffer.from(buf);
      }
    },
  })
);
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());

// CORS configuration - use ALLOWED_ORIGINS env var, fallback to FRONTEND_URL
const allowedOrigins = (process.env.ALLOWED_ORIGINS || FRONTEND_URL)
  .split(',')
  .map((url) => url.trim())
  .filter(Boolean);

app.use(
  cors({
    origin: (origin, callback) => {
      // Allow origin-less requests (server-to-server, health checks,
      // Cloudflare probes, curl, etc.)
      if (!origin) {
        return callback(null, true);
      }

      if (allowedOrigins.includes(origin)) {
        callback(null, true);
      } else if (process.env.NODE_ENV !== 'production') {
        // In development, allow localhost variants
        if (origin.includes('localhost') || origin.includes('127.0.0.1')) {
          callback(null, true);
        } else {
          callback(null, false);
        }
      } else {
        callback(null, false);
      }
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Cookie', 'X-Requested-With', 'Accept', 'Origin', 'X-Prefetch'],
    exposedHeaders: ['Set-Cookie'],
    maxAge: 86400,
  })
);

// ── CSRF: same-origin guard on state-changing requests ───────────────────────
// The auth cookie is `SameSite=None` in production, because the API and the two
// public sites live on different hosts — so the browser attaches it to
// cross-site requests as well. CORS does not close that: a plain <form> POST is
// a "simple request", it is sent with no preflight, and an attacker never needs
// to read the response to have already caused the write. Browsers do always
// send `Origin` on those, so rejecting an unrecognised one is enough.
//
// A request with no Origin at all is left alone: that is server-to-server
// traffic (propgrp.com's SSR, health checks, curl), which cannot be a browser
// forging a logged-in user's cookie.
app.use((req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
    next();
    return;
  }

  const origin = req.headers.origin;
  if (!origin || allowedOrigins.includes(origin)) {
    next();
    return;
  }

  if (
    process.env.NODE_ENV !== 'production' &&
    /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)
  ) {
    next();
    return;
  }

  logger.warn('Rejected cross-origin write', { origin, method: req.method, path: req.originalUrl });
  res.status(403).json({
    error: 'Forbidden',
    message: 'Cross-origin request rejected',
  });
});

// Rate limiting
// `max` is per-IP per-window. 200 was tight enough that a single visitor
// browsing ~5 properties with the CDN bypassed (image proxy + RSC chunks all
// counting against quota) could trip it, and CGNAT/corporate NAT users share
// IPs which compounds it. 1000/15min comfortably accommodates 100 concurrent
// real users while still rejecting obvious abuse.
const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 1000,
  standardHeaders: true,
  legacyHeaders: false,
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20, // Stricter for auth endpoints
  standardHeaders: true,
  legacyHeaders: false,
});

// Anything that sends mail or burns model credits on behalf of an anonymous
// caller gets its own bucket. The general limiter is sized for a person
// browsing properties; it is far too generous for an endpoint that costs money
// or lands in someone's inbox.
const expensiveLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  // propgrp.com forwards its leads from one server; see utils/storefront.ts.
  skip: (req) => trustedStorefront(req),
});

/**
 * Meta delivers every WhatsApp message and ad submission from a shared pool of
 * IPs, so a busy campaign looks like one very chatty client. Tripping the
 * general limit would make Meta retry, then disable the subscription — and
 * these requests are already gated by an HMAC signature, which is a stronger
 * check than counting requests per IP.
 */
const webhookLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 600,
  standardHeaders: true,
  legacyHeaders: false,
});

app.use('/api/webhooks/', webhookLimiter);
app.use('/api/', (req, res, next) =>
  req.path.startsWith('/webhooks/') ? next() : generalLimiter(req, res, next)
);
app.use('/api/auth/login', authLimiter);
app.use('/api/auth/register', authLimiter);
// Password reset was the one unmetered path into the mail provider: 1000
// requests/15min per IP is an email-bombing budget, not a rate limit.
app.use('/api/auth/forgot-password', authLimiter);
app.use('/api/auth/reset-password', authLimiter);
// The expensive bucket existed but was never applied to anything. These two are
// what it was written for: /api/ai-seo spends model credits per call and
// /api/contact puts mail in someone's inbox.
app.use('/api/ai-seo', expensiveLimiter);
app.use('/api/ai-property', expensiveLimiter);
app.use('/api/contact', expensiveLimiter);
// The client signing page is public: a visitor guessing tokens gets 30 tries.
app.use('/api/viewing-agreements/public', expensiveLimiter);
// Public AI search calls Anthropic per request — unmetered, that is somebody
// else's bill.

// Initialize Passport (JWT-only, no sessions)
app.use(passport.initialize());

// Health check endpoint
app.get('/api/health', async (_req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.json({
      status: 'ok',
      timestamp: new Date().toISOString(),
      environment: process.env.NODE_ENV || 'development',
      database: 'connected',
      uptime: process.uptime(),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    logger.error('Health check failed', error);
    res.status(503).json({
      status: 'error',
      timestamp: new Date().toISOString(),
      environment: process.env.NODE_ENV || 'development',
      database: 'disconnected',
      error: message,
    });
  }
});

// Also support /health for Docker health checks
app.get('/health', (_req, res) => {
  res.json({ status: 'ok' });
});

// API routes — core
app.use('/api/auth', authRoutes);
app.use('/api/buildings', privateFieldGuard, touchPropertyAfterEdit('building'), adoptMediaAfterEdit('building'), buildingRoutes);
app.use('/api/units', privateFieldGuard, touchPropertyAfterEdit('unit'), adoptMediaAfterEdit('unit'), unitRoutes);
app.use('/api/listings', privateFieldGuard, touchPropertyAfterEdit('listing'), listingRoutes);
app.use('/api/users', userRoutes);
app.use('/api/favorites', privateFieldGuard, favoriteRoutes);
app.use('/api/inquiries', inquiryRoutes);
app.use('/api/portfolio', portfolioRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/agent', agentRoutes);
// AI search was removed: three UNAUTHENTICATED endpoints called Claude on every
// request, rate-limited only by the 1000-req/15-min general limiter. With a
// leaked key that cost ~$100 in 24h. Answer explicitly rather than 404 so any
// stale client is unambiguous in the logs — and costs nothing.
app.all('/api/ai-search', (_req, res) => {
  res.status(410).json({ error: 'AI search has been removed.' });
});
app.all('/api/ai-search/*', (_req, res) => {
  res.status(410).json({ error: 'AI search has been removed.' });
});

app.use('/api/ai-seo', aiSeoRoutes);
app.use('/api/ai-property', aiPropertyRoutes);
app.use('/api/analytics', analyticsRoutes);
app.use('/api/content', contentRoutes);
app.use('/api/contact', contactRoutes);
app.use('/api/upload', uploadRoutes);
app.use('/api/documents', documentRoutes);
app.use('/api/files', fileRoutes);
app.use('/api/location-guides', locationGuideRoutes);
app.use('/api/storefront-order', storefrontOrderRoutes);
app.use('/api/share', privateFieldGuard, shareRoutes);
app.use('/api/submissions', submissionRoutes);
// Mounted ahead of the CRM router so /api/crm/inbox/* is not read as /:id.
app.use('/api/crm/inbox', inboxRoutes);
app.use('/api/crm/ads', adsRoutes);
app.use('/api/crm/ai-usage', aiUsageRoutes);
app.use('/api/crm/ai-settings', aiSettingsRoutes);
app.use('/api/crm/pipeline', pipelineRoutes);
app.use('/api/crm/calendar', calendarRoutes);
app.use('/api/google', googleRoutes);
app.use('/api/finance', financeRoutes);
app.use('/api/faq', faqRoutes);
app.use('/api/push', pushRoutes);
app.use('/api/crm', crmRoutes);
// Public by design — Meta calls it. Guarded by signature, not by auth.
app.use('/api/webhooks', webhookRoutes);

app.use('/api/fx-rates', fxRateRoutes);
app.use('/api/city-maps', cityMapRoutes);
app.use('/api/markets', marketRoutes);
app.use('/api/viewing-agreements', viewingAgreementRoutes);
app.use('/api/client-documents', clientDocumentRoutes);
app.use('/api/developers', developerRoutes);

// Legacy alias — keep /api/properties working during transition
app.use('/api/properties', privateFieldGuard, propertyRoutes);

// Global error handler
app.use(errorHandler);

// 404 handler
app.use('*', (_req, res) => {
  res.locals.noRoute = true;
  res.status(404).json({
    error: 'Not Found',
    message: `Route ${_req.originalUrl} not found`,
  });
});

// Graceful shutdown
async function shutdown() {
  logger.info('Shutting down gracefully');
  await prisma.$disconnect();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// Unhandled rejection / exception logging
process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled promise rejection', reason);
});

process.on('uncaughtException', (error) => {
  logger.error('Uncaught exception — shutting down', error);
  process.exit(1);
});

// Startup
async function startServer() {
  try {
    // Validate env before touching DB so missing config surfaces first
    validateEnv();
    await prisma.$queryRaw`SELECT 1`;
    logger.info('Database connected');

    // Deployment uses `prisma db push`, which creates columns but never runs a
    // migration's data statements — so anything that has to *change rows* runs
    // here instead.
    //
    // Each step gets its own guard on purpose: sharing one meant a failure in
    // the first silently skipped the second, and reported the wrong thing as
    // broken. Neither blocks startup — the site works without either.
    // Not guarded like the two below: until this has run, every project reads
    // as Lebanese. A failure stops the boot (the outer catch exits) so the
    // previous container keeps serving instead.
    await backfillCountryNames();

    try {
      await ensureReferenceCodes();
      logger.info('Reference codes ready');
    } catch (err) {
      logger.error('Could not initialise reference codes', { error: (err as Error).message });
    }

    try {
      await normaliseCrmData();
      logger.info('CRM data normalised');
    } catch (err) {
      logger.error('Could not normalise CRM data', { error: (err as Error).message });
    }

    // In the background: it copies files between buckets and must not hold
    // up the boot. Marked done only once every document has moved.
    void makeDocumentsPrivate().catch((err) =>
      logger.error('Could not move property documents to the private bucket', { error: (err as Error).message })
    );

    // Background jobs: keep the Instagram token from expiring, and pick up
    // clients the team has left waiting.
    startInstagramTokenRefresh();
    startQuietSweep();
    startFollowUpSweep();
    startCallSweep();
    // The company Google account, once someone connects it in Settings.
    startContactsSync();
    startCalendarSync();

    const server = app.listen(PORT, () => {
      logger.info('Server started', {
        port: PORT,
        env: process.env.NODE_ENV || 'development',
        cors: allowedOrigins,
      });
    });

    // Say on every boot whether Claude is actually reachable from this
    // container. Reads model metadata only — no tokens, no cost. A generation
    // that hangs until the gateway 502s tells the browser nothing (the 502
    // carries no CORS headers, so it surfaces as a CORS error); this puts the
    // real answer in the deploy log. Fire-and-forget: it must never delay boot
    // or bring the server down.
    if (isAiEnabled()) {
      void checkAiAccess()
        .then(({ ok, detail }) =>
          ok ? logger.info(`AI ready — ${detail}`) : logger.error(`AI unavailable — ${detail}`),
        )
        .catch((err) => logger.error('AI check failed', err));
    } else {
      logger.info('AI is off (AI_ENABLED is not "true", or no ANTHROPIC_API_KEY)');
    }

    // Keep-alive must exceed Cloudflare's timeout (100s) to prevent
    // intermittent 520 / ERR_CONNECTION_TIMED_OUT errors.
    server.keepAliveTimeout = 120_000;
    server.headersTimeout = 125_000;
  } catch (error) {
    logger.error('Failed to start server', error);
    process.exit(1);
  }
}

startServer();

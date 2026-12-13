// Sentry is initialized in instrument.js via `node --import ./instrument.js`.
// We still import it here so we can call setupExpressErrorHandler() below.
import * as Sentry from "@sentry/node";
import { sweepTeacherDeletions } from './utils/teacherDeletion.js';
import logger from "./utils/logger.js";
import swaggerUi from "swagger-ui-express";
import { swaggerSpec } from "./docs/swagger.js";
import express from "express";
import mongoose from "mongoose";
import cors from "cors";
import http from "http";
import { pipeline } from "node:stream/promises";
import { GetObjectCommand } from "@aws-sdk/client-s3";
import { s3 } from "./utils/s3.js";
import compression from "compression";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const frontendPath = path.join(__dirname, '../dist');

import {
  apiLimiter,
  realtimeLimiter,
  pollingLimiter,
} from "./middleware/rateLimiter.js";
import { config } from "./config/config.js";
import {
  securityHeaders,
  noSqlInjectionProtection,
  xssProtection,
  parameterPollutionProtection,
  sanitizeRequest,
  sanitizeBody,
  requestLimits
} from "./middleware/security.js";

logger.info("✅ Environment Check:");
logger.info("  MongoDB:", process.env.MONGO_URI ? "✓ Configured" : "✗ Missing");
logger.info("  JWT Secret:", process.env.JWT_SECRET ? "✓ Configured" : "✗ Missing");
logger.info("  Email:", process.env.EMAIL_USER ? "✓ Configured" : "✗ Missing");

import { initializeSocket } from './socketServer.js';
import { verifyEmailConfig } from "./utils/emailService.js";
import { linkPreviewHandler } from "./utils/linkPreview.js";
import v1Router from "./routes/v1.js";
import Center from "./models/master/Center.js";
import { getDb, closeConnection, closeAllConnections } from "./config/dbManager.js";
import { startCenterJobSync, stopCenterJobs, stopAllCenterJobs, runningCenterJobs } from "./utils/centerJobs.js";
import { startStandaloneDailyReports, stopStandaloneDailyReports } from './utils/standaloneDailyReports.js';
import { startStandaloneClassReminders, stopStandaloneClassReminders } from './utils/standaloneClassReminders.js';
import { startStandaloneLessonScheduler, stopStandaloneLessonScheduler } from './utils/standaloneLessonScheduler.js';
import { errorHandler, notFoundHandler, registerProcessHandlers } from "./middleware/errorHandler.js";
import healthRoutes from "./routes/healthRoutes.js";
import { sweepExpiredSessionsFromDb } from "./utils/sessionManager.js";
import { SESSION_CLEANUP_INTERVAL_MS } from "./config/constants.js";
import redisClient from "./config/redis.js";
import { applyLivePlugins, applyPresencePlugin, setLiveIO } from "./utils/liveUpdates.js";
import { requestMonitor } from "./middleware/requestMonitor.js";
import { startMonitorChecks } from "./utils/monitorChecks.js";
import { centerFromRequest, pwaIcon, manifestIcons, ICON_SIZES } from "./utils/pwaIcons.js";

// "data-changed" pushes — must be attached before any center model is compiled
applyLivePlugins();
applyPresencePlugin();

const app = express();
const httpServer = http.createServer(app);

// ── Server-level timeouts ─────────────────────────────────────────────────────
// setTimeout: close TCP sockets idle for 30 s — defends against slowloris
//   (client that opens a connection but never finishes sending the request).
// keepAliveTimeout: keep-alive window. Set above Caddy/nginx defaults (75 s)
//   so Node doesn't close a reused connection before the proxy can reuse it.
// headersTimeout: must exceed keepAliveTimeout to avoid a race where the
//   socket keep-alive fires while headers are still being processed.
httpServer.setTimeout(30_000);
httpServer.keepAliveTimeout = 65_000;
httpServer.headersTimeout   = 66_000;

// Initialize Socket.IO (async — sets up Redis adapter when REDIS_URL is set)
const io = await initializeSocket(httpServer);
setLiveIO(io);

// Trust proxy if behind reverse proxy
if (config.trustProxy) {
  app.set('trust proxy', 1);
}

// Serve /assets chunks BEFORE CORS — JS/CSS bundles are public, no origin check needed.
// Only /assets is served here; manifest.json stays dynamic (handled later as a route).
// Filenames are content-hashed by Vite, so they can be cached forever — a new
// deploy produces new names. (Caddy only adds this header on the main domain;
// this covers center subdomains and custom domains too.)
app.use('/assets', express.static(path.join(frontendPath, 'assets'), {
  maxAge: '1y',
  immutable: true,
}));

// Security Middleware
// NOTE: these run before the body parser, so they only see headers + query
// string. JSON bodies are NoSQL-sanitized by sanitizeBody after express.json()
// below. Bodies are deliberately NOT passed through xssProtection/trimming —
// that would alter passwords containing & < or spaces and break those logins.
app.use(securityHeaders);
app.use(noSqlInjectionProtection);
app.use(xssProtection);
app.use(parameterPollutionProtection);
app.use(sanitizeRequest);

// ── CORS domain cache ─────────────────────────────────────────────────────────
// Custom-domain lookups are cached in Redis so we don't hit MongoDB on every
// preflight. Allowed domains cache for 10 min; denied ones for 2 min (shorter
// so a newly-verified domain propagates quickly). Both cases are cached —
// without negative caching, unknown hostnames still cause a DB hit each time.
const CORS_ALLOWED_TTL = 600;  // 10 minutes
const CORS_DENIED_TTL  = 120;  // 2 minutes

async function isCorsAllowed(hostname) {
  const key = `cors:${hostname}`;

  if (redisClient) {
    try {
      const cached = await redisClient.get(key);
      if (cached !== null) return cached === '1';
    } catch (_) { /* Redis unavailable — fall through to DB */ }
  }

  const match = await Center.findOne(
    { customDomain: hostname, domainVerified: true, status: 'active' },
    { _id: 1 }   // projection — we only need existence, not the full doc
  ).lean();

  const allowed = !!match;

  if (redisClient) {
    try {
      await redisClient.setex(key, allowed ? CORS_ALLOWED_TTL : CORS_DENIED_TTL, allowed ? '1' : '0');
    } catch (_) { /* cache write failure is non-fatal */ }
  }

  return allowed;
}

// CORS Configuration — allows static origins + verified custom domains
app.use(cors({
  origin: async (origin, callback) => {
    if (!origin) return callback(null, true);
    if (config.corsOrigins.includes(origin)) return callback(null, true);

    try {
      const hostname = new URL(origin).hostname;

      // Allow any center subdomain under clemify.com
      if (hostname.endsWith('.clemify.com')) return callback(null, true);

      // Allow verified custom domains — result is cached in Redis
      if (await isCorsAllowed(hostname)) return callback(null, true);
    } catch (_) { /* invalid URL — fall through */ }

    callback(new Error('Not allowed by CORS'));
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  // x-share-access: short-lived token for public homework/quiz share links (utils/shareLink.js)
  // x-analytics-unlock: session token from the admin analytics PIN (middleware/analyticsPinMiddleware.js)
  // x-device-id / x-device-key: sent on login to bind the session to this browser
  allowedHeaders: ['Content-Type', 'Authorization', 'x-center-slug', 'x-share-access', 'x-analytics-unlock', 'x-device-id', 'x-device-key'],
  maxAge: 3600
}));

// Make io available to routes if needed
app.set('io', io);

// Security middleware for publicly-served upload directories.
// nosniff prevents browser MIME sniffing; the strict CSP blocks any script execution
// if a dangerous file somehow reaches disk. Blocked extensions are a backstop layer.
const BLOCKED_UPLOAD_EXTS = new Set(['.svg', '.html', '.htm', '.xml', '.js', '.mjs', '.php', '.sh']);
const serveUploadSecure = (req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'");
  if (BLOCKED_UPLOAD_EXTS.has(path.extname(req.path).toLowerCase())) {
    return res.status(403).json({ success: false, message: 'File type not allowed' });
  }
  next();
};

// Public uploads — branding assets and teacher photos are needed before / outside auth
app.get('/uploads/branding/_platform/cloud/:name', serveUploadSecure, async (req, res, next) => {
  const { name } = req.params;
  if (!s3 || !/^board-\d+-[a-f0-9]{8}\.(jpg|png|webp|gif)$/.test(name)) return res.sendStatus(404);
  try {
    const object = await s3.send(new GetObjectCommand({ Bucket: process.env.S3_BUCKET, Key: 'platform/board/' + name }));
    res.type(path.extname(name)).set('Cache-Control', 'public, max-age=86400');
    await pipeline(object.Body, res);
  } catch (err) {
    if (err.name === 'NoSuchKey' && !res.headersSent) return res.sendStatus(404);
    if (!res.destroyed) next(err);
  }
});
app.use('/uploads/branding', serveUploadSecure, express.static(path.join(__dirname, 'uploads', 'branding')));
app.use('/uploads/teachers', serveUploadSecure, express.static(path.join(__dirname, 'uploads', 'teachers')));

// Block direct static access to private upload directories.
// Clients must go through the authenticated API routes instead:
//   recordings → GET /api/recordings/:id/stream  (verifyToken)
//   content    → GET /api/content/file/:bookingId (verifyToken)
//   homework   → GET /api/homework/... routes     (verifyToken)
app.use('/uploads/recordings', (_req, res) => res.status(403).json({ message: 'Access denied' }));
app.use('/uploads/content', (_req, res) => res.status(403).json({ message: 'Access denied' }));
app.use('/uploads/homework', (_req, res) => res.status(403).json({ message: 'Access denied' }));
app.use('/uploads/library', (_req, res) => res.status(403).json({ message: 'Access denied' })); // via /api/v1/library links only

// Body parser with size limits
app.use(express.json(requestLimits.json));
app.use(express.urlencoded(requestLimits.urlencoded));
// Express 5 leaves req.body undefined when a request has no body (Express 4 gave {}),
// so the many `const { x } = req.body` handlers threw a 500 on a body-less PATCH/POST.
// (multipart routes still get their body from multer.)
app.use((req, _res, next) => { if (req.body === undefined) req.body = {}; next(); });
app.use(sanitizeBody); // strip $-operators now that req.body exists

app.use(compression({
  level: 6,           // compression level 1-9 (6 = good balance of speed vs size)
  threshold: 1024,    // only compress responses > 1KB (no point compressing tiny ones)
  filter: (req, res) => {
    // Don't compress SSE streams (Socket.IO handles its own compression)
    if (req.headers["x-no-compression"]) return false;
    return compression.filter(req, res);
  },
}));

// App Health: tag each request with its center and record the main actions
// (logins, bookings, classes, homework, payments) and any server error.
app.use('/api', requestMonitor);

// ── Application-level request timeout ────────────────────────────────────────
// Fires a 503 if any route handler hasn't sent a response within 30 seconds.
// This is distinct from the TCP socket timeout above: it catches handlers that
// hang (e.g. a stalled DB query) even when the connection itself stays active.
// The timer is cleared on 'finish' (normal response) and 'close' (client abort).
// Streaming routes (recordings, SSE) must call req.clearRequestTimeout() or
// call res.setTimeout(0) to disable per-response.
const REQUEST_TIMEOUT_MS = 30_000;
app.use((req, res, next) => {
  let timer = null;
  const start = () => {
    timer = setTimeout(() => {
      if (!res.headersSent) {
        logger.warn('Request timeout', { method: req.method, path: req.path });
        res.status(503).json({ success: false, message: 'Request timeout' });
      }
    }, REQUEST_TIMEOUT_MS);
  };
  // File uploads: a 9 MB recording part on a slow connection takes well over
  // 30 s just to arrive, so the clock starts once the body has been received —
  // only the handler's own work is timed. (Load test: 44/90 recording parts
  // were cut off mid-upload by this timer.)
  if (/^multipart\/form-data/i.test(req.headers['content-type'] || '')) req.once('end', start);
  else start();
  const clear = () => clearTimeout(timer);
  res.on('finish', clear);
  res.on('close', clear);
  // Routes that make slow external calls (e.g. OpenAI) can call this to opt out.
  req.clearRequestTimeout = clear;
  next();
});

// Health checks — no rate limit, no auth, no tenant middleware
app.use("/api/health", healthRoutes);

// API documentation — Swagger UI
// Off in production: a public, complete map of every endpoint makes it easier
// to find weak spots. Set ENABLE_API_DOCS=true to expose it there on purpose.
if (config.nodeEnv !== "production" || process.env.ENABLE_API_DOCS === "true") {
  app.use("/api/docs", swaggerUi.serve, swaggerUi.setup(swaggerSpec, {
    customSiteTitle: "ELP API Docs",
    customCss: ".swagger-ui .topbar { background: linear-gradient(135deg, #0369a1, #0ea5e9); } .swagger-ui .topbar-wrapper img { display: none; } .swagger-ui .topbar-wrapper::before { content: 'English Learning Platform API'; color: #fff; font-size: 18px; font-weight: 700; }",
    swaggerOptions: { persistAuthorization: true },
  }));
  // Raw JSON spec (useful for importing into Postman)
  app.get("/api/docs.json", (_req, res) => res.json(swaggerSpec));
}

// CSP violation reports — browsers POST here when a Content-Security-Policy is violated.
// No auth required (reports come from the browser, before any JS runs).
// Logs in production so you can spot real violations vs. browser extensions.
app.post("/api/v1/csp-report", express.json({ type: "application/csp-report", limit: "10kb" }), (req, res) => {
  if (config.nodeEnv === "production") {
    const report = req.body?.["csp-report"] || req.body;
    logger.warn("CSP violation", { report });
    Sentry.captureMessage("CSP violation", {
      level: "warning",
      extra: { report },
    });
  }
  res.status(204).end();
});

app.use("/api/v1/", apiLimiter);

app.use("/api/v1/classroom", realtimeLimiter);
app.use("/api/v1/agora", realtimeLimiter);

app.use("/api/v1/group-chats", pollingLimiter);

// In PM2 cluster mode each worker gets NODE_APP_INSTANCE = '0', '1', '2'…
// Only the first worker (or a non-clustered process) should run background
// schedulers and sweep jobs — otherwise every instance fires the same job.
const isFirstWorker = !process.env.NODE_APP_INSTANCE || process.env.NODE_APP_INSTANCE === '0';

// MongoDB connection
mongoose
  .connect(process.env.MONGO_URI, {
    maxPoolSize: 50,  // was 20 — supports up to 4 cluster instances × 50 = 200 total connections
    minPoolSize: 10,  // was 5
    serverSelectionTimeoutMS: 5000,
    socketTimeoutMS: 45000,
    connectTimeoutMS: 10000,
    heartbeatFrequencyMS: 10000,
  })
  .then(async () => {
    logger.info("Master MongoDB connected");

    // Mongoose builds indexes in the background and swallows failures. The
    // one-email-per-center index fails if two live centers already share an
    // admin email — say so loudly instead of silently running without it.
    Center.init().catch((err) => {
      logger.error(
        "Center indexes could not be built — duplicate data must be fixed first " +
        "(run: node scripts/auditPastBugs.js — it lists admin emails used by two centers)",
        { error: err?.message },
      );
    });

    // Schedulers and sweep jobs run on the first worker only.
    // In PM2 cluster mode all other workers skip this block entirely.
    if (isFirstWorker) {
      try {
        // Per-center jobs (utils/centerJobs.js): started for every active center now, then
        // kept in sync every minute — newly approved / invited / reactivated centers get
        // theirs without a restart, and suspended / deleted ones are stopped. A center
        // whose DB can't be reached is retried and never blocks the others.
        await startCenterJobSync();
        startStandaloneDailyReports();
        startStandaloneLessonScheduler();
        startStandaloneClassReminders();
        logger.info(`🏢 Background jobs running for ${runningCenterJobs().length} active center(s)`);

        // App Health checks + alerts to the super admin (email / WhatsApp)
        startMonitorChecks();

        // Hourly background sweep: remove expired/inactive sessions from all
        // center DBs. Re-fetches active centers each tick so newly added centers
        // are included without a server restart. Processed in batches of 10 to
        // avoid opening too many DB connections simultaneously.
        setInterval(async () => {
          try {
            const currentCenters = await Center.find({ status: "active" }).select("slug").lean();
            for (let i = 0; i < currentCenters.length; i += 10) {
              const batch = currentCenters.slice(i, i + 10);
              await Promise.allSettled(batch.map(async (center) => {
                try {
                  const db = await getDb(center.slug);
                  await sweepExpiredSessionsFromDb(db);
                } catch (e) {
                  logger.error(`Session sweep failed for ${center.slug}:`, { error: e?.message });
                }
              }));
            }
          } catch (e) {
            logger.error("Session sweep: failed to fetch centers:", { error: e?.message });
          }
        }, SESSION_CLEANUP_INTERVAL_MS);

        const checkTeacherDeletions = () => sweepTeacherDeletions().catch(err => logger.error('Teacher deletion sweep failed', { error: err.message }));
        void checkTeacherDeletions();
        setInterval(checkTeacherDeletions, 60000).unref();

        // Daily purge job: hard-delete center data for soft-deleted centers whose
        // scheduledDeletionAt has passed. Drops the per-center MongoDB database.
        setInterval(async () => {
          try {
            const due = await Center.find({
              status: "deleted",
              scheduledDeletionAt: { $lte: new Date() },
            }).select("slug centerName").lean();

            for (const center of due) {
              try {
                stopCenterJobs(center.slug); // its jobs must not run against the dropped DB
                const db = await getDb(center.slug);
                await db.dropDatabase();
                await closeConnection(center.slug);
                await Center.deleteOne({ slug: center.slug });
                logger.info(`🗑️ Purged center DB and record: ${center.slug} (${center.centerName})`);
              } catch (e) {
                logger.error(`Purge failed for ${center.slug}:`, { error: e?.message });
              }
            }
          } catch (e) {
            logger.error("Purge job: failed to fetch due centers:", { error: e?.message });
          }
        }, 24 * 60 * 60 * 1000); // once per day
      } catch (err) {
        logger.error("❌ Failed to start per-center schedulers:", { error: err?.message });
      }
    } else {
      logger.info(`⏭️ Worker ${process.env.NODE_APP_INSTANCE} — skipping schedulers (handled by worker 0)`);
    }

    // Master DB keep-alive ping
    setInterval(async () => {
      try {
        await mongoose.connection.db.admin().ping();
        logger.info('🏓 Master DB keep-alive ping');
      } catch (e) {
        logger.error('Master DB ping failed:', { error: e?.message });
      }
    }, 5 * 60 * 1000);
  })
  .catch((err) => {
    logger.error("❌ MongoDB connection error:", { error: err?.message });
    process.exit(1);
  });



// Root endpoint — full structure only in development
app.get("/", (req, res) => {
  if (config.nodeEnv === 'production') {
    return res.sendFile(path.join(frontendPath, 'index.html'));
  }
  res.json({
    message: "📘 English Teaching Platform API is running!",
    endpoints: {
      teachers: {
        "GET /api/teachers": "Get all teachers",
        "POST /api/teachers": "Create new teacher",
        "PUT /api/teachers/:id": "Update teacher",
        "DELETE /api/teachers/:id": "Delete teacher",
      },
      students: {
        "GET /api/students": "Get all students",
        "POST /api/students": "Create new student",
        "PUT /api/students/:id": "Update student",
        "DELETE /api/students/:id": "Delete student",
        "POST /api/students/:id/payment": "Record payment for student",
        "GET /api/students/:id/payments": "Get payments for student",
      },
      payments: {
        "GET /api/payments": "Get all payments (global history)",
      },
    },
  });
});

// Versioned API
app.use("/api/v1", v1Router);

// Center app icons for install / home screen (utils/pwaIcons.js):
//   /pwa-icon/192.png, /pwa-icon/512.png, /pwa-icon/512-maskable.png, /pwa-icon/180.png (iPhone)…
// Made from the center's logo, or its initial on its brand colour. No center → Clemify icon.
app.get('/pwa-icon/:file', async (req, res) => {
  const m = /^(\d+)(-maskable)?\.png$/.exec(req.params.file || '');
  const size = m ? Number(m[1]) : 0;
  if (!ICON_SIZES.includes(size)) return res.status(404).end();
  try {
    const center = await centerFromRequest(req);
    if (!center) return res.redirect(302, '/icons/icon.svg');
    const png = await pwaIcon(center, size, !!m[2]);
    res.setHeader('Content-Type', 'image/png');
    // ?v= changes with the branding, so a versioned URL can be cached for long
    res.setHeader('Cache-Control', req.query.v ? 'public, max-age=2592000' : 'public, max-age=3600');
    return res.send(png);
  } catch (err) {
    logger.error('PWA icon error:', { error: err?.message });
    return res.redirect(302, '/icons/icon.svg');
  }
});

// Dynamic PWA manifest — serves center-branded manifest per tenant
app.get('/manifest.json', async (req, res) => {
  try {
    // Custom domain → subdomain → x-center-slug (dev proxy); mirrors tenantMiddleware
    const center = await centerFromRequest(req);

    // No center resolved — serve the platform default
    if (!center) {
      return res.sendFile(path.join(frontendPath, 'manifest.json'));
    }

    const b = center.branding || {};
    const name = center.centerName;
    const shortName = name.length > 14 ? name.split(' ')[0] : name;
    // Square PNGs in the exact sizes phones require — a raw logo with sizes "any" was
    // rejected by Chrome, which then fell back to the Clemify icon
    const icons = manifestIcons(center);
    const icon = icons[0].src;

    res.setHeader('Content-Type', 'application/manifest+json');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    return res.json({
      name,
      short_name: shortName,
      description: `${name} — Online Learning Platform`,
      start_url: '/',
      scope: '/',
      display: 'standalone',
      orientation: 'portrait-primary',
      background_color: '#0a0d1f',
      theme_color: b.primaryColor || '#4F46E5',
      categories: ['education'],
      lang: 'en',
      icons,
      shortcuts: [
        {
          name: 'Student Login',
          short_name: 'Student',
          description: 'Sign in as a student',
          url: '/student/login',
          icons: [{ src: icon, sizes: '192x192', type: 'image/png' }],
        },
        {
          name: 'Teacher Login',
          short_name: 'Teacher',
          description: 'Sign in as a teacher',
          url: '/teacher/login',
          icons: [{ src: icon, sizes: '192x192', type: 'image/png' }],
        },
        {
          name: 'Admin Login',
          short_name: 'Admin',
          description: 'Sign in as an admin',
          url: '/admin/login',
          icons: [{ src: icon, sizes: '192x192', type: 'image/png' }],
        },
      ],
    });
  } catch (err) {
    logger.error('Dynamic manifest error:', { error: err?.message });
    return res.sendFile(path.join(frontendPath, 'manifest.json'));
  }
});

// Share links (homework / quiz / parent class check): same SPA page, but with
// Open Graph tags so WhatsApp, Facebook, Zalo… show a rich preview card.
app.get(["/hw/:token", "/q/:token", "/ac/:token"], linkPreviewHandler(frontendPath));

// Serve remaining frontend public assets (icons, fonts, robots.txt, etc.)
// express.static only serves files that physically exist in dist — anything
// that doesn't match falls through to the SPA fallback below.
// The /assets mount at the top of this file is a fast-path for JS/CSS chunks;
// this catch-all handles everything else from Vite's public/ directory.
app.use('/teacher-mode/family', (_req, res, next) => {
  res.set({ 'Cache-Control': 'private, no-store', 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer' });
  next();
});
app.use(express.static(frontendPath));

// Unknown API paths get a JSON 404 — not the SPA page with a 200 (which hid typos
// and removed endpoints from API clients and monitoring)
app.use('/api', notFoundHandler);

// SPA fallback — all other unmatched routes serve index.html
app.get('/{*path}', (req, res) => {
  res.sendFile(path.join(frontendPath, 'index.html'));
});

// 404 + global error handlers (must come after all routes)
app.use(notFoundHandler);
Sentry.setupExpressErrorHandler(app);
app.use(errorHandler);

// Verify email configuration on startup
verifyEmailConfig()
  .then(isValid => {
    if (isValid) {
      logger.info("Email service configured");
    } else {
      logger.warn("Email service not configured - notifications disabled");
      Sentry.captureMessage("Email service not configured — RESEND_API_KEY missing or invalid", "warning");
    }
  })
  .catch(err => {
    logger.error("❌ verifyEmailConfig threw:", { error: err?.message });
  });

// Start server
const PORT = process.env.PORT || 5000;
httpServer.listen(PORT, () => {
  logger.info(`🚀 Server running on http://localhost:${PORT}`);
  logger.info(`🔌 Socket.IO initialized for whiteboard sharing`);
});

// Process-level uncaught exception + unhandled rejection handlers
registerProcessHandlers();

// ── Graceful shutdown ─────────────────────────────────────────────────────────
// Order:
//   1. Stop accepting new HTTP + WS connections
//   2. Wait for in-flight HTTP requests to finish (httpServer.close)
//   3. Close Socket.IO (drains active socket connections)
//   4. Close all per-center MongoDB connections
//   5. Close master MongoDB connection
//   6. Exit cleanly
// A 15-second hard-kill ensures we never hang forever (e.g. a stalled request).

let isShuttingDown = false;

const shutdown = async (signal) => {
  if (isShuttingDown) return;
  isShuttingDown = true;

  logger.info(`\n${signal} received — starting graceful shutdown`);

  // Hard-kill timer — if anything below stalls, we still exit
  const forceExit = setTimeout(() => {
    logger.error("❌ Graceful shutdown timed out — forcing exit");
    process.exit(1);
  }, 15_000).unref();

  try {
    // 1. Stop accepting new connections
    await new Promise((resolve) => httpServer.close(resolve));
    logger.info("HTTP server closed");

    // 2. Close Socket.IO (tells clients to reconnect elsewhere)
    await new Promise((resolve) => io.close(resolve));
    logger.info("Socket.IO closed");

    // 3. Stop per-center background jobs, then close all per-center DB connections
    stopAllCenterJobs();
    stopStandaloneDailyReports();
    stopStandaloneLessonScheduler();
    stopStandaloneClassReminders();
    await closeAllConnections();
    logger.info("Per-center DB connections closed");

    // 4. Close master DB connection
    await mongoose.connection.close(false);
    logger.info("Master DB connection closed");

    clearTimeout(forceExit);
    logger.info("👋 Shutdown complete");
    process.exit(0);
  } catch (err) {
    logger.error("❌ Error during shutdown:", { error: err?.message });
    process.exit(1);
  }
};

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

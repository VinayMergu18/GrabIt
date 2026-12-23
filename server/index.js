/**
 * GrabIt Server v3.0
 * Local-first download server for YouTube, Instagram, and generic websites.
 * Starts HTTP + WebSocket on port 7272.
 */

process.title = 'GrabitServer';

const express = require('express');
const { createServer } = require('http');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const { initWebSocket } = require('./modules/websocket');
const { initDB } = require('./modules/db');
const { startupCookieExtract } = require('./modules/cookies');
const { initQueue } = require('./modules/queue');
const { log, LOG_FILE, ERR_FILE } = require('./modules/logger');

const probeRoutes = require('./modules/routes/probe');
const downloadRoutes = require('./modules/routes/download');
const queueRoutes = require('./modules/routes/queue');
const historyRoutes = require('./modules/routes/history');
const settingsRoutes = require('./modules/routes/settings');
const slideRoutes = require('./modules/routes/slide');
const cookiesRoutes = require('./modules/routes/cookies');
const logsRoutes    = require('./modules/routes/logs');
const playlistStore = require('./modules/playlist-store');
const { createRequestGuard, isAllowedOrigin } = require('./modules/security');

const PORT = 7272;
const IDLE_SHUTDOWN_MS = 15 * 1000;
const SERVER_DATA_DIR = path.join(__dirname, 'data');
const TOKEN_FILE = path.join(SERVER_DATA_DIR, 'server-token');
const EXTENSION_ID_FILE = path.join(__dirname, '..', 'extension-id.txt');

function loadServerToken() {
  fs.mkdirSync(SERVER_DATA_DIR, { recursive: true });
  const token = process.env.GRABIT_SERVER_TOKEN ||
    (fs.existsSync(TOKEN_FILE) ? fs.readFileSync(TOKEN_FILE, 'utf8').trim() : '');
  if (token && !/^[a-f0-9]{64}$/.test(token)) throw new Error('GrabIt server token is invalid; reinstall the Native Messaging host.');
  if (token) return token;
  const generated = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(TOKEN_FILE, generated, { mode: 0o600 });
  return generated;
}

function loadExtensionId() {
  const id = process.env.GRABIT_EXTENSION_ID ||
    (fs.existsSync(EXTENSION_ID_FILE) ? fs.readFileSync(EXTENSION_ID_FILE, 'utf8').trim() : '');
  if (id && !/^[a-p]{32}$/.test(id)) throw new Error('GRABIT_EXTENSION_ID must be a 32-character Chrome extension ID.');
  return id || null;
}

async function main() {
  const serverToken = loadServerToken();
  const extensionId = loadExtensionId();
  log.info('main', 'GrabIt server starting v3.0');
  log.info('main', `Log files`, { main: LOG_FILE, errors: ERR_FILE });


  playlistStore.clearAll();
  log.ok('main', 'Cleared playlist cache files after startup');
  // Init persistent storage
  await initDB();
  log.ok('main', 'Database initialised');

  // Extract cookies from browser at startup (best-effort)
  await startupCookieExtract();
  log.ok('main', 'Cookie extraction done');

  // Init download queue manager
  initQueue();
  log.ok('main', 'Queue initialised');

  const app = express();
  let activeRequests = 0;
  app.use((req, res, next) => {
    activeRequests++;
    let completed = false;
    const release = () => {
      if (completed) return;
      completed = true;
      activeRequests--;
    };
    res.once('finish', release);
    res.once('close', release);
    next();
  });
  app.use((req, res, next) => {
    if (req.method !== 'OPTIONS' && !isAllowedOrigin(req.get('Origin'), extensionId)) {
      return res.status(403).json({ error: 'Origin is not authorized.' });
    }
    next();
  });
  app.use(createRequestGuard({ extensionId, token: serverToken }));
  app.use(cors({
    origin: (origin, callback) => callback(null, isAllowedOrigin(origin, extensionId)),
    allowedHeaders: ['Content-Type', 'Authorization'],
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']
  }));
  app.use(express.json({ limit: '10mb' }));

  // ── Request logger middleware ──────────────────────────────────────────────
  app.use((req, res, next) => {
    const t0 = Date.now();
    res.on('finish', () => {
      const level = res.statusCode >= 500 ? 'error'
                  : res.statusCode >= 400 ? 'warn'
                  : 'debug';
      log[level]('HTTP', `${req.method} ${req.path} → ${res.statusCode} (${Date.now() - t0}ms)`, {
        status: res.statusCode,
        queryKeys: Object.keys(req.query),
        bodyKeys: req.method !== 'GET' ? Object.keys(req.body || {}) : undefined
      });
    });
    next();
  });

  // Health check (extension pings this on open)
  app.get('/health', (req, res) => res.json({ ok: true, auth: true, version: '3.0.0' }));

  // Mount route modules
  app.use('/probe',    probeRoutes);
  app.use('/download', downloadRoutes);
  app.use('/queue',    queueRoutes);
  app.use('/history',  historyRoutes);
  app.use('/settings', settingsRoutes);
  app.use('/slide',    slideRoutes);
  app.use('/cookies',  cookiesRoutes);
  app.use('/logs',     logsRoutes);

  // ── Global error handler ──────────────────────────────────────────────────
  app.use((err, req, res, next) => {
    log.error('express', `Unhandled route error: ${err.message}`, {
      path: req.path, stack: err.stack?.split('\n').slice(0,4).join(' | ')
    });
    res.status(500).json({ error: err.message });
  });

  const httpServer = createServer(app);
  const webSocketServer = initWebSocket(httpServer, { extensionId, token: serverToken });

  httpServer.listen(PORT, '127.0.0.1')
    .on('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        log.error('main', `Address already in use: ${err.address}:${err.port}`, err);
        console.error(`\n[GrabIt] Error: Address already in use ${err.address}:${err.port}`);
        console.error('[GrabIt] Another instance of GrabIt may already be running.');
        console.error('[GrabIt] Please stop the existing instance or change the port in server/index.js\n');
        process.exit(1);
      } else {
        log.error('main', `Server error: ${err.message}`, err);
        console.error(`\n[GrabIt] Server error: ${err.message}\n`);
        process.exit(1);
      }
    })
    .on('listening', () => {
      log.ok('main', `Server ready`, { http: `http://127.0.0.1:${PORT}`, ws: `ws://127.0.0.1:${PORT}` });
      log.ok('main', `Logs writing to ${LOG_FILE}`);
      console.log(`\n[GrabIt] Server ready — http://127.0.0.1:${PORT}`);
      console.log(`[GrabIt] Live logs: tail -f "${LOG_FILE}"`);
      console.log(`[GrabIt] Errors only: tail -f "${ERR_FILE}"\n`);
    });

  let idleSince = Date.now();
  const idleTimer = setInterval(() => {
    const { getQueue, STATUSES } = require('./modules/queue');
    const activeStatuses = new Set([
      STATUSES.QUEUED, STATUSES.RETRY_WAIT, STATUSES.DOWNLOADING, STATUSES.VERIFYING
    ]);
    const hasActiveJobs = getQueue().some(item => activeStatuses.has(item.status));
    const hasActiveWork = activeRequests > 0 || probeRoutes.hasActiveEnrichment();
    if (hasActiveJobs || hasActiveWork) {
      idleSince = null;
      return;
    }
    if (idleSince === null) idleSince = Date.now();
    if (Date.now() - idleSince < IDLE_SHUTDOWN_MS) return;

    clearInterval(idleTimer);
    log.info('main', 'Download queue idle; shutting down server');
    webSocketServer.clients.forEach(client => client.close(1001, 'Server idle'));
    webSocketServer.close();
    httpServer.close(() => process.exit(0));
  }, 5000);

  process.on('uncaughtException', (err) => {
    log.error('uncaughtException', err.message, err);
    console.error('[GrabIt] Uncaught exception:', err.message);
  });

  process.on('unhandledRejection', (reason) => {
    const msg = reason instanceof Error ? reason.message : String(reason);
    log.error('unhandledRejection', msg, reason instanceof Error ? reason : { reason: msg });
  });
}

main();

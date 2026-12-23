/**
 * websocket.js — Real-time broadcasting to extension clients.
 *
 * Events:
 *   connected           → sent on connect with server version
 *   queue_update        → { queue: Item[] }
 *   download_progress   → { id, progress }  (debounced 200ms)
 *   download_complete   → { id, file, ... }
 *   download_error      → { id, error }
 *   probe_result        → { tabId, result }
 *   playlist_progress   → { scanId, playlistId, tabId, completed, total, videoTotals, audioTotals, totalDuration, done }
 *   slide_update        → { tabId, slideIndex }
 */

'use strict';

const { WebSocketServer } = require('ws');
const { scanCache } = require('./scan-cache');

let wss = null;
const clients = new Set();
const progressTimers = new Map();
const PROGRESS_DEBOUNCE_MS = 200;

function initWebSocket(httpServer, { extensionId, token }) {
  wss = new WebSocketServer({
    server: httpServer,
    verifyClient: ({ origin, req }, done) => {
      const offeredProtocols = (req.headers['sec-websocket-protocol'] || '')
        .split(',')
        .map(protocol => protocol.trim());
      const authorized = require('./security').isAllowedOrigin(origin, extensionId) &&
        offeredProtocols.includes(`grabit-auth-${token}`);
      done(authorized, authorized ? undefined : 403, authorized ? undefined : 'Forbidden');
    }
  });

  wss.on('connection', (ws) => {
    ws.isAlive = true;
    clients.add(ws);
    console.log(`[WS] Client connected (${clients.size} total)`);

    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('close', () => { clients.delete(ws); console.log(`[WS] Client disconnected (${clients.size} remaining)`); });
    ws.on('error', (err) => { console.warn('[WS] Client error:', err.message); clients.delete(ws); try { ws.terminate(); } catch {} });

    safeSend(ws, { type: 'connected', version: '4.0.0' });
    try { const { getQueue } = require('./queue'); safeSend(ws, { type: 'queue_update', queue: getQueue() }); } catch {}
  });

  // Ping every 20s; drop dead clients
  const pingInterval = setInterval(() => {
    for (const ws of [...clients]) {
      if (!ws.isAlive) { ws.terminate(); clients.delete(ws); continue; }
      ws.isAlive = false;
      try { ws.ping(); } catch { clients.delete(ws); }
    }
  }, 20000);
  wss.on('close', () => clearInterval(pingInterval));
  console.log('[WS] WebSocket server initialized');
  return wss;
}

function broadcast(eventType, payload) {
  if (!wss) return;
  const msg = JSON.stringify({ type: eventType, ...payload, ts: Date.now() });
  for (const ws of [...clients]) { if (ws.readyState === 1) safeSend(ws, msg, true); }
}

function safeSend(ws, data, isString = false) {
  try { ws.send(isString ? data : JSON.stringify(data)); } catch {}
}

function broadcastProgress(id, progress, meta = {}, immediate = false) {
  // Store the latest progress and optional meta (e.g., playlist counters)
  progressTimers.set(id, { progress, meta });

  // If immediate is requested, flush any pending debounce and broadcast right away
  if (immediate) {
    if (progressTimers.has(`${id}-timeout`)) {
      clearTimeout(progressTimers.get(`${id}-timeout`));
      progressTimers.delete(`${id}-timeout`);
    }
    const latest = progressTimers.get(id);
    progressTimers.delete(id);
    if (latest && latest.progress) broadcast('download_progress', { id, progress: latest.progress, ...latest.meta });
    return;
  }

  // Set up debounced broadcast if not already pending
  if (!progressTimers.has(`${id}-timeout`)) {
    progressTimers.set(`${id}-timeout`, setTimeout(() => {
      const latest = progressTimers.get(id);
      progressTimers.delete(id);
      progressTimers.delete(`${id}-timeout`);
      if (latest && latest.progress) {
        // Merge progress and meta into the broadcast payload
        broadcast('download_progress', { id, progress: latest.progress, ...latest.meta });
      }
    }, PROGRESS_DEBOUNCE_MS));
  }
}

function broadcastComplete(id, info) {
  if (progressTimers.has(id)) { clearTimeout(progressTimers.get(id)); progressTimers.delete(id); }
  broadcast('download_complete', { id, ...info });
}

function broadcastVideoComplete(id, info) {
  broadcast('download_video_complete', { id, ...info });
}

function broadcastError(id, error) {
  if (progressTimers.has(id)) { clearTimeout(progressTimers.get(id)); progressTimers.delete(id); }
  broadcast('download_error', { id, error });
}

function broadcastQueueUpdate(items) {
  broadcast('queue_update', { queue: items });
}

function broadcastSlideUpdate(tabId, slideIndex) {
  broadcast('slide_update', { tabId, slideIndex });
}

function broadcastProbeResult(tabId, result) {
  broadcast('probe_result', { tabId, result });
}

/**
 * Called by playlist-worker.js as each batch of videos resolves.
 * Also persists progress to scan cache.
 */
function broadcastPlaylistProgress(playlistId, tabId, data) {
  // Broadcast to clients
  broadcast('playlist_progress', { playlistId, tabId, ...data });

  // Also save to scan cache
  try {
    const progress = {
      scanId: data.scanId,
      playlistId,
      tabId,
      scannedCount: (data.completed || 0) + (data.skipped || 0),
      totalVideos: data.total,
      videoTotals: data.videoTotals,
      audioTotals: data.audioTotals,
      videoSizeIsEstimate: data.videoSizeIsEstimate,
      subtitleSizeIsEstimate: data.subtitleSizeIsEstimate,
      audioSizeIsEstimate: data.audioSizeIsEstimate,
      partial: data.partial,
      skipped: data.skipped || 0,
      totalDuration: data.totalDuration || 0,
      completed: data.done,
      lastUpdated: Date.now()
    };
    scanCache.save(tabId, playlistId, progress);
  } catch (e) {
    console.warn('[websocket] Failed to save scan progress:', e);
  }
}

module.exports = {
  initWebSocket, broadcast,
  broadcastProgress, broadcastComplete, broadcastError,
  broadcastVideoComplete,
  broadcastQueueUpdate, broadcastSlideUpdate,
  broadcastProbeResult, broadcastPlaylistProgress
};
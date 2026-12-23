/**
 * routes/probe.js — Media detection endpoints.
 *
 * GET  /probe/quick?url=...     Stage 1: instant URL analysis  (<1ms)
 * POST /probe/deep              Stage 2: full yt-dlp metadata probe
 * POST /probe/batch             Batch probe multiple URLs
 * POST /probe/cancel/:id        Cancel in-progress playlist enrichment
 *
 * Playlist workflow:
 *   POST /probe/deep with a playlist URL returns the flat playlist result
 *   (title, count, no sizes yet) AND immediately starts playlist-worker.js
 *   in the background. The worker broadcasts `playlist_progress` WS events
 *   as each video resolves, updating the UI's size totals live.
 */

'use strict';

const express = require('express');
const router  = express.Router();
const log     = require('../logger').child('routes/probe.js');

const { quickAnalyze, probeYouTube, probeInstagram, probeGeneric, detectPlatform, detectYouTubeType } = require('../detector');
const { broadcastProbeResult } = require('../websocket');
const { getCookiesFilePath }   = require('../cookies');
const playlistStore            = require('../playlist-store');

// Active playlist enrichment handles keyed by scanId
const activeEnrichments = new Map();

function _scanId(tabId, playlistId) {
  return `tab-${tabId}:${playlistId || 'unknown'}`;
}

function _publicProbeResult(result) {
  const { entries, ...safe } = result;
  if (Array.isArray(entries)) {
    safe.entries = entries.map((entry, index) => ({
      position: index + 1,
      id: entry.id,
      title: entry.title || `Video ${index + 1}`,
      thumbnail: entry.thumbnail || entry.thumbnails?.at(-1)?.url || null,
      duration: entry.duration || 0
    }));
  }
  return safe;
}

function _startEnrichment(playlistResult, tabId, scanId) {
  if (!playlistResult.entries?.length || !playlistResult.enriching) return;
  if (!scanId) return;

  // Cancel any stale enrichment for the same tab+playlist scan
  if (activeEnrichments.has(scanId)) return;

  const { startPlaylistEnrichment } = require('../playlist-worker');
  const cookieFile = getCookiesFilePath?.() || null;

  // const handle = startPlaylistEnrichment(scanId, playlistResult.playlistId, tabId, playlistResult.entries, cookieFile);
  const handle = startPlaylistEnrichment(
    playlistResult.playlistId,
    tabId,
    playlistResult.entries,
    cookieFile,
    scanId,
    progress => {
      if (!progress.done) return;
      playlistStore.patch(scanId, {
        ...progress,
        scanStatus: 'complete',
        enriching: false
      });
      activeEnrichments.delete(scanId);
    }
  );
  activeEnrichments.set(scanId, handle);

  // Auto-cleanup after 30 minutes regardless of whether the scan completes
  setTimeout(() => { activeEnrichments.delete(scanId); }, 30 * 60 * 1000);
}

// Stage 1: Instant URL analysis
router.hasActiveEnrichment = () => activeEnrichments.size > 0;

router.get('/quick', (req, res) => {
  const { url } = req.query;
  if (!url) return res.status(400).json({ error: 'url required' });
  log.info('GET /quick', 'Request', { url });
  try {
    const result = quickAnalyze(url);
    log.ok('GET /quick', 'Result', { platform: result.platform, contentType: result.contentType });
    res.json(result);
  } catch (e) {
    log.error('GET /quick', 'Failed', e);
    res.status(500).json({ error: e.message });
  }
});

// Stage 2: Deep probe + background playlist enrichment
router.post('/deep', async (req, res) => {
  const { url, tabId } = req.body;
  const sizeMode = ['Q', 'A', 'N'].includes(req.body.sizeMode) ? req.body.sizeMode : 'Q';
  if (!url) return res.status(400).json({ error: 'url required' });

  const platform = detectPlatform(url);
  log.info('POST /deep', 'Request received', { url, platform, tabId });

  try {
    let result;
    const t0 = Date.now();

    if (platform === 'youtube')        result = await probeYouTube(url, sizeMode);
    else if (platform === 'instagram') result = await probeInstagram(url, req.body.currentSlide || 0);
    else                               result = await probeGeneric(url);

    log.ok('POST /deep', `Probe complete in ${Date.now() - t0}ms`, {
      platform, contentType: result.contentType,
      title: result.title?.slice(0, 80),
      formatsCount: result.videoFormats?.length ?? result.formats?.length ?? 0,
      hasSubtitles: result.hasSubtitles,
      audioFormatsCount: result.audioFormats?.length ?? 0,
      error: result.error || null
    });

    if (tabId) broadcastProbeResult(tabId, _publicProbeResult(result));
    if ((result.contentType === 'playlist' || result.contentType === 'mix_playlist') && sizeMode === 'Q') {
      const scanId = _scanId(tabId, result.playlistId || result.title || url);
      let existing = playlistStore.get(scanId);

      if (existing?.scanStatus === 'cancelled') {
        playlistStore.remove(scanId);
        existing = null;
      }

      if (existing) {
        log.info('POST /deep', 'Returning existing playlist scan state', { scanId, tabId, playlistId: existing.playlistId, scanStatus: existing.scanStatus });
        if (existing.scanStatus === 'scanning' && !activeEnrichments.has(scanId)) {
          _startEnrichment(existing, tabId, scanId);
        }
        const safeExisting = _publicProbeResult(existing);
        if (tabId) broadcastProbeResult(tabId, safeExisting);
        return res.json(safeExisting);
      }

      const hasEntries = Boolean(result.entries?.length);
      const scanState = playlistStore.save(scanId, {
        ...result,
        scanId,
        tabId,
        sizeMode,
        playlistTitle: result.title,
        scanStatus: hasEntries ? 'scanning' : 'complete',
        completed: 0,
        skipped: 0,
        total: result.itemCount,
        totalDuration: 0,
        done: !hasEntries,
        lastUpdated: Date.now(),
        enriching: hasEntries
      });

      if (hasEntries) _startEnrichment(scanState, tabId, scanId);
      const safe = _publicProbeResult(scanState);
      return res.json(safe);
    }

    const safe = _publicProbeResult(result);
    res.json(safe);
  } catch (e) {
    log.error('POST /deep', 'Probe threw an exception', {
      url, platform, errorMsg: e.message,
      stack: e.stack?.split('\n').slice(0,5).join(' | ')
    });
    res.status(500).json({ error: e.message, platform });
  }
});

// Cancel an in-progress playlist enrichment
router.post('/cancel/:id', (req, res) => {
  const scanId = req.params.id;
  const handle = activeEnrichments.get(scanId);
  if (handle) {
    handle.cancel();
    activeEnrichments.delete(scanId);
  }
  playlistStore.patch(scanId, { scanStatus: 'cancelled', done: true, enriching: false });
  res.json({ ok: true });
});

// Batch probe (up to 10 URLs)
router.post('/batch', async (req, res) => {
  const { urls } = req.body;
  if (!Array.isArray(urls) || !urls.length) return res.status(400).json({ error: 'urls array required' });

  const results = await Promise.allSettled(
    urls.slice(0, 10).map(url => {
      const p = detectPlatform(url);
      if (p === 'youtube')   return probeYouTube(url);
      if (p === 'instagram') return probeInstagram(url);
      return probeGeneric(url);
    })
  );

  res.json(results.map((r, i) => ({
    url: urls[i],
    ...(r.status === 'fulfilled' ? r.value : { error: r.reason?.message })
  })));
});


module.exports = router;

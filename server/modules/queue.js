/**
 * queue.js — Download queue manager.
 *
 * Key fixes:
 *  - cancelDownload actually kills the child process (taskkill on Win, SIGTERM→SIGKILL on *nix)
 *  - Deduplication: same URL+action won't be re-queued while active
 *  - Temp file cleanup on cancel
 *  - processQueue is re-entrant safe
 *  - broadcastQueueUpdate sends items array (not queue)
 *  - Completed items pruned after 30 min to avoid unbounded memory
 */

'use strict';

const { randomUUID } = require('crypto');
const { broadcastQueueUpdate, broadcastComplete, broadcastError } = require('./websocket');
const { addHistory, getSettings, getSavedQueue, saveQueue } = require('./db');
const { classifyDownloadError } = require('./downloader');
const {
  downloadYouTubeVideo, downloadYouTubeVideoWithSubs, downloadYouTubeAudio, downloadYouTubePlaylist,
  downloadInstagramReel, downloadInstagramReelAudio, downloadInstagramPhoto,
  downloadInstagramCarouselAll, downloadInstagramCarouselFiltered,
  downloadInstagramCarouselSlide, downloadInstagramSlide, downloadInstagramSlideAudio,
  downloadGeneric, downloadStream, verifyFile
} = require('./downloader');

const fs = require('fs');
const path = require('path');

const queue = new Map();
let running = 0;
let draining = false;

const STATUSES = {
  QUEUED:      'queued',
  RETRY_WAIT:  'retry_wait',
  DOWNLOADING: 'downloading',
  VERIFYING:   'verifying',
  COMPLETE:    'complete',
  FAILED:      'failed',
  CANCELLED:   'cancelled'
};

// Prune old completed/cancelled after 30 min
setInterval(() => {
  const cutoff = Date.now() - 30 * 60 * 1000;
  for (const [id, item] of queue.entries()) {
    if ((item.status === STATUSES.COMPLETE || item.status === STATUSES.CANCELLED) &&
        item.completedAt && item.completedAt < cutoff) {
      queue.delete(id);
    }
  }
  persistQueue();
}, 5 * 60 * 1000);

function cfg() {
  const s = getSettings();
  return {
    maxConcurrent: Math.max(
      s.youtube?.concurrentDownloads   || 2,
      s.instagram?.concurrentDownloads || 2,
      s.generic?.concurrentDownloads   || 2
    ),
    retries: {
      youtube:   s.youtube?.retryCount   ?? 3,
      instagram: s.instagram?.retryCount ?? 3,
      generic:   s.generic?.retryCount   ?? 2
    },
    autoRetry: {
      youtube: s.youtube?.autoRetry !== false,
      instagram: s.instagram?.autoRetry !== false,
      generic: s.generic?.autoRetry !== false
    }
  };
}

function serialize(item) {
  return {
    id: item.id, url: item.url, title: item.title,
    requestKey: item.requestKey,
    platform: item.platform, action: item.action,
    status: item.status, progress: item.progress,
    error: item.error, warning: item.warning, addedAt: item.addedAt,
    startedAt: item.startedAt, completedAt: item.completedAt,
    file: item.file, folder: item.folder,
    retryCount: item.retryCount, maxRetries: item.maxRetries,
    priority: item.priority, options: item.options,
    verified: item.verified, completedVideos: item.completedVideos
  };
}

function persistQueue() {
  saveQueue(Array.from(queue.values()).map(serialize));
}

function broadcast() {
  broadcastQueueUpdate(Array.from(queue.values()).map(serialize));
}

function initQueue() {
  let recovered = false;
  for (const saved of getSavedQueue()) {
    if (!saved?.id || !saved.url || !saved.action) continue;
    const interrupted = [STATUSES.DOWNLOADING, STATUSES.VERIFYING, STATUSES.RETRY_WAIT].includes(saved.status);
    const item = {
      ...saved,
      status: interrupted ? STATUSES.QUEUED : saved.status,
      error: interrupted ? 'Resuming after server restart.' : saved.error,
      startedAt: interrupted ? null : saved.startedAt,
      progress: interrupted ? { percent: 0, speed: null, eta: null, totalSize: null } : saved.progress,
      maxRetries: saved.maxRetries ?? (cfg().retries[saved.platform] || 2),
      cancelled: false,
      proc: null,
      tempFiles: []
    };
    queue.set(item.id, item);
    recovered ||= interrupted;
  }
  persistQueue();
  console.log(`[Queue] Initialized with ${queue.size} persisted item(s)`);
  if (recovered) setImmediate(drain);
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function requestKey(params) {
  let identity = params.url;
  if (params.platform === 'youtube') {
    try {
      const parsed = new URL(params.url);
      const playlistId = parsed.searchParams.get('list');
      const videoId = parsed.searchParams.get('v') ||
        parsed.pathname.match(/\/(?:shorts|live|embed)\/([^/?]+)/)?.[1] ||
        (parsed.hostname === 'youtu.be' ? parsed.pathname.split('/').filter(Boolean)[0] : null);
      identity = params.action?.startsWith('download_playlist') && playlistId
        ? `playlist:${playlistId}`
        : videoId ? `video:${videoId}` : parsed.href;
    } catch {}
  }
  return `${params.platform || 'unknown'}:${identity}:${params.action}:${stableStringify(params.options || {})}`;
}

function addToQueue(params) {
  // Dedup: same url+action+options already active OR recently completed?
  const recentCompletionCutoff = Date.now() - (60 * 60 * 1000); // 1 hour

  const key = requestKey(params);
  for (const item of queue.values()) {
    const isSameJob = (item.requestKey || requestKey(item)) === key;

    const isActive = item.status === STATUSES.QUEUED ||
      item.status === STATUSES.RETRY_WAIT ||
      item.status === STATUSES.DOWNLOADING ||
      item.status === STATUSES.VERIFYING;
    const isRecentlyCompleted =
      (item.status === STATUSES.COMPLETE || item.status === STATUSES.CANCELLED) &&
      item.completedAt && item.completedAt > recentCompletionCutoff;

    if (isSameJob && (isActive || isRecentlyCompleted)) {
      console.log(`[Queue] Dedup: ${params.action} ${params.url}`);
      return item.id;
    }
  }

  const c  = cfg();
  const id = randomUUID();
  queue.set(id, {
    id,
    url:         params.url,
    title:       params.title || 'Loading...',
    requestKey:  key,
    platform:    params.platform,
    action:      params.action,
    options:     params.options || {},
    status:      STATUSES.QUEUED,
    progress:    { percent: 0, speed: null, eta: null, totalSize: null },
    error:       null,
    addedAt:     Date.now(),
    startedAt:   null,
    completedAt: null,
    file:        null,
    folder:      null,
    retryCount:  0,
    maxRetries:  params.maxRetries ?? (c.autoRetry[params.platform] ? (c.retries[params.platform] ?? 2) : 0),
    priority:    params.priority || 0,
    cancelled:   false,
    proc:        null,
    tempFiles:   []
  });

  broadcast();
  persistQueue();
  setImmediate(drain);
  return id;
}

async function drain() {
  if (draining) return;
  draining = true;
  try {
    const c = cfg();
    while (running < c.maxConcurrent) {
      const next = Array.from(queue.values())
        .filter(i => i.status === STATUSES.QUEUED)
        .sort((a, b) => b.priority - a.priority || a.addedAt - b.addedAt)[0];
      if (!next) break;

      next.status    = STATUSES.DOWNLOADING;
      next.startedAt = Date.now();
      running++;
      broadcast();
      persistQueue();

      runItem(next).finally(() => {
        running = Math.max(0, running - 1);
        broadcast();
        setImmediate(drain);
      });
    }
  } finally {
    draining = false;
  }
}

async function runItem(item) {
  try {
    item.persistState = persistQueue;
    const result = await executeDownload(item);

    if (item.cancelled) {
      item.status = STATUSES.CANCELLED; item.completedAt = Date.now();
      cleanTempFiles(item); persistQueue(); return;
    }

    item.status = STATUSES.VERIFYING; broadcast();
    const requireVideo = item.platform === 'youtube' &&
      !item.action.includes('audio') &&
      !item.action.includes('subs_only');
    const requireAudio = item.platform === 'youtube' && item.action.includes('audio');
    const v = result.file
      ? await verifyFile(result.file, { requireVideo, requireAudio })
      : { ok: result.success === true || Boolean(result.failedVideos?.length), reason: 'No output file was reported' };
    if (!v.ok && !result.failedVideos?.length) {
      throw new Error(`Downloaded output failed integrity verification: ${v.reason}`);
    }

    if (result.failedVideos?.length) {
      item.status = STATUSES.FAILED;
      item.completedAt = Date.now();
      item.file = result.file || null;
      item.folder = result.folder || (result.file ? path.dirname(result.file) : null);
      item.verified = Boolean(result.completedVideos?.length && v.ok);
      item.completedVideos = result.completedVideos || [];
      item.options.failedVideos = result.failedVideos;
      item.options.failedPlaylistSelection = result.failedVideos.map(video => video.position).join(',');
      item.error = `${result.failedVideos.length} of ${item.options.playlistTotal} selected videos failed. Retry will target only failed videos.`;
      addHistory({
        id: item.id, url: item.url, title: item.title,
        platform: item.platform, action: item.action,
        file: item.file, folder: item.folder, size: v.size || null,
        status: 'partial', verified: item.verified, downloadedAt: Date.now(),
        failedVideos: result.failedVideos
      });
      broadcastError(item.id, item.error);
      broadcast();
      persistQueue();
      return;
    }

    item.status      = STATUSES.COMPLETE;
    item.completedAt = Date.now();
    item.file        = result.file   || null;
    item.folder      = result.folder || null;
    item.verified    = v.ok;
    item.warning     = result.subtitleWarning || null;
    item.progress    = { ...item.progress, percent: 100 };

    addHistory({
      id: item.id, url: item.url, title: item.title,
      platform: item.platform, action: item.action,
      file: item.file, folder: item.folder,
      size: v.size || null, status: 'complete',
      verified: v.ok, downloadedAt: Date.now(),
      completedVideos: result.completedVideos || undefined
    });

    broadcastComplete(item.id, {
      file: item.file,
      folder: item.folder,
      verified: v.ok,
      title: item.title,
      channelName: item.options.channelName || item.title,
      platform: item.platform,
      action: item.action
    });
    item.completedVideos = result.completedVideos || [];
    persistQueue();

  } catch (err) {
    if (item.cancelled) {
      item.status = STATUSES.CANCELLED; item.completedAt = Date.now();
      cleanTempFiles(item); persistQueue(); return;
    }
    const classification = classifyDownloadError(err);
    if (classification.alternateExtractor && item.options.alternateExtractor) {
      classification.retryable = false;
    }
    if (classification.retryable && item.retryCount < item.maxRetries) {
      item.retryCount++;
      item.status = STATUSES.RETRY_WAIT;
      item.error  = `${classification.category}; retry ${item.retryCount}/${item.maxRetries}: ${err.message.slice(0, 120)}`;
      if (classification.alternateExtractor) item.options.alternateExtractor = true;
      item.proc   = null;
      const delay = Math.min(5 * 60 * 1000,
        (classification.delayMs || 1000) * (2 ** (item.retryCount - 1)));
      persistQueue();
      console.warn(`[Queue] Retry ${item.retryCount} for ${item.id} in ${delay}ms (${classification.category})`);
      setTimeout(() => {
        if (item.status !== STATUSES.RETRY_WAIT || item.cancelled) return;
        item.status = STATUSES.QUEUED;
        broadcast();
        persistQueue();
        setImmediate(drain);
      }, delay);
    } else {
      item.status      = STATUSES.FAILED;
      item.completedAt = Date.now();
      item.error       = err.message.slice(0, 300);
      broadcastError(item.id, item.error);
      persistQueue();
    }
  }
}

function cleanTempFiles(item) {
  for (const f of (item.tempFiles || [])) {
    if (/\.part(?:\.|$)/i.test(f)) continue;
    if (!path.resolve(f).split(path.sep).includes('.tmp')) continue;
    try {
      if (!fs.existsSync(f)) continue;
      const st = fs.statSync(f);
      if (st.isDirectory()) fs.rmSync(f, { recursive: true, force: true });
      else fs.unlinkSync(f);
    } catch (error) {
      console.warn(`[Queue] Could not clean temporary file ${f}: ${error.message}`);
    }
  }
  item.tempFiles = [];
}

async function executeDownload(item) {
  const { url, platform, action, options, id } = item;

  if (platform === 'youtube') {
    if (action === 'download_video')           return downloadYouTubeVideo(url, options, id, item);
    if (action === 'download_video_subs' || action === 'download_video_subtitles')
      return downloadYouTubeVideoWithSubs(url, { ...options, subsOnly: false }, id, item);
    if (action === 'download_subs_only')       return downloadYouTubeVideoWithSubs(url, { ...options, subsOnly: true }, id, item);
    if (action === 'download_audio')           return downloadYouTubeAudio(url, options, id, item);
    if (action.startsWith('download_playlist'))
      return downloadYouTubePlaylist(url, {
        ...options,
        audioOnly: action.includes('audio'),
        subtitles: action.includes('subtitle') || action.endsWith('_subs')
      }, id, item);
  }

  if (platform === 'instagram') {
    if (action === 'download_reel')            return downloadInstagramReel(url, options, id, item);
    if (action === 'download_story')           return downloadInstagramReel(url, options, id, item);
    if (action === 'download_reel_audio' || action === 'download_story_audio')
      return downloadInstagramReelAudio(url, options, id, item);
    if (action === 'download_photo')           return downloadInstagramPhoto(url, options, id, item);
    if (action === 'download_video')           return downloadInstagramReel(url, options, id, item);
    if (action === 'download_audio')           return downloadInstagramReelAudio(url, options, id, item);
    if (action === 'download_all_slides')      return downloadInstagramCarouselAll(url, options, id, item);
    if (action === 'download_photos_only') {
      const idx = (options.slides || []).filter(s => s.mediaType === 'photo').map(s => s.index + 1).join(',');
      if (!idx) throw new Error('No photo slides');
      return downloadInstagramCarouselFiltered(url, idx, options, id, item);
    }
    if (action === 'download_videos_only') {
      const idx = (options.slides || []).filter(s => s.mediaType === 'video').map(s => s.index + 1).join(',');
      if (!idx) throw new Error('No video slides');
      return downloadInstagramCarouselFiltered(url, idx, options, id, item);
    }
    if (action === 'download_slide') {
      const slideObj = options.slide || { index: options.slideIndex || 0 };
      return downloadInstagramSlide(url, slideObj, options, id, item);
    }
    if (action === 'download_slide_audio') {
      const slideObj = options.slide || { index: options.slideIndex || 0 };
      return downloadInstagramSlideAudio(url, slideObj, options, id, item);
    }
    if (action === 'download_current_slide' || action === 'download_selected_slide')
      return downloadInstagramCarouselSlide(url, options.slideIndex || 0, options, id, item);
  }

  if (action === 'download_stream') return downloadStream(url, options, id, item);

  return downloadGeneric(url, options, id, item);
}

function getQueue()  { return Array.from(queue.values()).map(serialize); }
function getItem(id) { const i = queue.get(id); return i ? serialize(i) : null; }

function cancelDownload(id) {
  const item = queue.get(id);
  if (!item) return false;
  item.cancelled = true;

  if (item.status === STATUSES.QUEUED || item.status === STATUSES.RETRY_WAIT) {
    item.status = STATUSES.CANCELLED; item.completedAt = Date.now();
    broadcast(); persistQueue(); return true;
  }

  if (item.proc) {
    const proc = item.proc;
    if (process.platform === 'win32') {
      try { require('child_process').execSync(`taskkill /pid ${proc.pid} /T /F`, { stdio: 'ignore' }); } catch {}
    } else {
      try { proc.kill('SIGTERM'); } catch {}
      setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} }, 2000);
    }
    item.proc = null;
  }
  broadcast(); persistQueue(); return true;
}

function removeFromQueue(id) {
  cancelDownload(id);
  setTimeout(() => { queue.delete(id); broadcast(); persistQueue(); }, 250);
}

function retryDownload(id) {
  const item = queue.get(id);
  if (!item || (item.status !== STATUSES.FAILED && item.status !== STATUSES.CANCELLED)) return false;
  if (item.options?.failedPlaylistSelection) {
    item.options.playlistSelection = item.options.failedPlaylistSelection;
    item.options.playlistTotal = item.options.failedPlaylistSelection.split(',').filter(Boolean).length;
    item.options.playlistDownloaded = 0;
  }
  item.status = STATUSES.QUEUED; item.cancelled = false; item.error = null;
  item.retryCount = 0; item.proc = null; item.progress = { percent: 0 };
  item.completedAt = null;
  broadcast(); persistQueue(); setImmediate(drain); return true;
}

function setPriority(id, priority) {
  const item = queue.get(id);
  if (!item) return false;
  item.priority = priority; broadcast(); persistQueue(); return true;
}

function clearCompleted() {
  for (const [id, item] of queue.entries()) {
    if (item.status === STATUSES.COMPLETE || item.status === STATUSES.CANCELLED) queue.delete(id);
  }
  broadcast(); persistQueue();
}

module.exports = {
  initQueue, addToQueue, getQueue, getItem,
  cancelDownload, removeFromQueue, retryDownload,
  setPriority, clearCompleted, STATUSES
};

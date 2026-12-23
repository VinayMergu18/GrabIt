import { getQuickJS } from './qjs.bundle.js';

/**
 * sw.js — Background service worker with web stream detection.
 *
 * Stream detection uses two complementary methods:
 *   1. chrome.webRequest (network level) — catches every m3u8/mpd/mp4 request
 *      automatically for every tab, zero code injection needed.
 *   2. DOM scanner (via scripting.executeScript) — called when popup opens
 *      to find <video>, <source>, and data-src attributes already in the page.
 *
 * Per-tab stream store: Map<tabId, Map<url, StreamInfo>>
 * Cleared on tab navigation/removal. Badge shows live stream count.
 *
 * ── Fixes applied in this revision ──────────────────────────────────────
 *  1. parseHlsMaster used the invalid property access `a.GROUP-ID`, which
 *     JS parses as `a.GROUP - ID` and throws a ReferenceError ("ID is not
 *     defined") the moment a master playlist declares an #EXT-X-MEDIA
 *     AUDIO group — i.e. almost any modern adaptive HLS stream. Because
 *     that throw happened inside enrichManifest's try/catch, it was
 *     silently swallowed and the stream fell back to the single-source
 *     fallback, silently losing quality/variant selection. Fixed to use
 *     bracket access `a['GROUP-ID']`.
 *  2. Stream registration ran on chrome.webRequest.onBeforeRequest, which
 *     fires BEFORE onSendHeaders. That meant requestHeaders.get(requestId)
 *     was always empty at the moment a stream was first recorded, so
 *     referer/origin/auth/cookie headers were never actually attached to
 *     newly detected streams — breaking downloads of signed/CDN-protected
 *     or referer-locked streams (the exact case the code's own comments
 *     say this map exists for). Fixed by moving extension-pattern-based
 *     detection to onSendHeaders, where details.requestHeaders is already
 *     populated and available synchronously.
 *  3. The shared `requestHeaders` map (populated for every xmlhttprequest/
 *     media/other request on every site, used to support the content-type
 *     based CDN detection in onHeadersReceived) was never cleaned up,
 *     growing without bound for the lifetime of the service worker. Added
 *     onCompleted/onErrorOccurred listeners to evict entries once a
 *     request finishes.
 *  4. lastCookieExtraction (per-tab cooldown map) was never cleaned up on
 *     tab close. Now cleared alongside tabStreams in onRemoved.
 *  5. Removed dead code that was never called or read anywhere in this
 *     file: playlistProgressMap, SKIP_EXT, hlsBytes(), fetchBytes().
 *     offlineStreamDownload() always routes through the LibAV worker
 *     (vdownDownload) now, so the old raw byte-fetch helpers were stale
 *     leftovers from an earlier implementation.
 */

'use strict';
console.log('[sw.js] Script starting');


// ── Stream store ──────────────────────────────────────────────────────────────
/** @type {Map<number, Map<string, StreamInfo>>} */
const tabStreams = new Map();
const offlineStreamJobs = new Map();
const offlineAbortControllers = new Map();
const DEFAULT_PREFERRED_QUALITY = 1080;
const OFFLINE_QUEUE_KEY = 'grabit_offline_stream_queue_v1';
const STREAM_STORE_KEY = 'grabit_streams_by_tab_v1';
let persistStreamsTimer = null;
// MV3 can suspend the service worker within seconds. Persist playlist metadata
// per tab; preview Blob URLs are regenerated after a service-worker restart.
const streamStoreReady = chrome.storage.session.get(STREAM_STORE_KEY).then(result => {
  for (const [tabId, savedStreams] of Object.entries(result[STREAM_STORE_KEY] || {})) {
    const id = Number(tabId);
    if (!Number.isInteger(id) || !Array.isArray(savedStreams)) continue;
    const current = tabStreams.get(id) || new Map();
    for (const stream of savedStreams) {
      if (!stream?.url || current.has(stream.url)) continue;
      delete stream.previewUrl; delete stream.previewPending; delete stream.previewFailed;
      if ((!Array.isArray(stream.variants) || stream.variants.length === 0) &&
          !['HLS', 'DASH', 'YouTube'].includes(stream.type)) {
        stream.variants = [sourceVariant(stream.url, stream.type)];
      }
      if (!stream.recommendedVariantId && Array.isArray(stream.variants)) {
        stream.recommendedVariantId = recommendedVariantId(stream.variants, stream.preferredEntry);
      }
      current.set(stream.url, stream);
    }
    tabStreams.set(id, current);
    updateBadge(id, current.size);
  }
}).catch(error => console.debug('[Stream store] restore failed:', error));
const offlineQueueReady = chrome.storage.session.get(OFFLINE_QUEUE_KEY).then(result => {
  for (const job of result[OFFLINE_QUEUE_KEY] || []) if (job?.id) offlineStreamJobs.set(job.id, job);
  let interruptedJob = false;
  for (const job of offlineStreamJobs.values()) {
    if (job.browserDownloadId != null && job.status === 'downloading') {
      void syncOfflineBrowserDownload(job.id);
    } else if (job.status === 'downloading') {
      if (job.workerDownloadId) {
        try {
          vdownChannel.postMessage({
            channel: 2,
            msg: { name: 'abort_download', data: { download_id: job.workerDownloadId } }
          });
        } catch (error) {
          console.warn('[Stream queue] Could not stop an orphaned worker task:', error);
        }
      }
      job.status = 'failed';
      job.error = 'Stream processing was interrupted when GrabIt restarted. Retry the download.';
      job.progress = { ...job.progress, detail: 'Interrupted — retry available' };
      interruptedJob = true;
    }
  }
  if (interruptedJob) publishOfflineQueue();
}).catch(error => console.debug('[Offline queue] restore failed:', error));

function persistStreamStore() {
  clearTimeout(persistStreamsTimer);
  persistStreamsTimer = setTimeout(() => {
    const saved = Object.fromEntries([...tabStreams].map(([tabId, streams]) => [tabId, [...streams.values()].map(stream => {
      const copy = { ...stream }; delete copy.previewUrl; delete copy.previewPending; delete copy.previewFailed; return copy;
    })]));
    chrome.storage.session.set({ [STREAM_STORE_KEY]: saved }).catch(error => console.debug('[Stream store] save failed:', error));
  }, 100);
}

function publishOfflineQueue() {
  const jobs = [...offlineStreamJobs.values()].sort((a, b) => b.createdAt - a.createdAt);
  chrome.storage.session.set({ [OFFLINE_QUEUE_KEY]: jobs }).catch(() => {});
  chrome.runtime.sendMessage({ type: 'offline_queue_update', queue: jobs }).catch(() => {});
}

function updateOfflineJob(id, patch) {
  const job = offlineStreamJobs.get(id);
  if (!job) return;
  Object.assign(job, patch);
  publishOfflineQueue();
}

function revokeWorkerBlobUrl(blobUrl) {
  if (!blobUrl) return;
  try {
    vdownChannel.postMessage({
      channel: 2,
      msg: { name: 'revoke_blob_url', data: { blob_url: blobUrl } }
    });
  } catch (error) {
    console.warn('[GrabIt] Failed to release stream Blob URL:', error);
  }
}

async function syncOfflineBrowserDownload(jobId) {
  const job = offlineStreamJobs.get(jobId);
  if (!job?.browserDownloadId || job.status !== 'downloading') return;
  try {
    const [download] = await chrome.downloads.search({ id: job.browserDownloadId });
    if (!download) return;
    if (download.state === 'complete') {
      if (!download.filename || download.fileSize === 0) {
        updateOfflineJob(jobId, { status: 'failed', error: 'Chrome saved an empty stream file.' });
      } else {
        updateOfflineJob(jobId, {
          status: 'complete',
          file: download.filename,
          progress: { percent: 100, detail: 'Saved to Streams' }
        });
      }
      revokeWorkerBlobUrl(job.blobUrl);
      updateOfflineJob(jobId, { blobUrl: null });
    } else if (download.state === 'interrupted') {
      updateOfflineJob(jobId, {
        status: job.cancelRequested ? 'cancelled' : 'failed',
        error: job.cancelRequested ? null : (download.error || 'Download interrupted'),
        progress: job.cancelRequested ? { percent: 0, detail: 'Cancelled' } : job.progress
      });
      revokeWorkerBlobUrl(job.blobUrl);
      updateOfflineJob(jobId, { blobUrl: null });
    }
  } catch (error) {
    console.debug('[Stream download] could not reconcile browser state:', error);
  }
}
// Request headers are needed for signed/CDN streams that reject a bare fetch.
// Populated by the broad onSendHeaders listener below and evicted once the
// underlying network request finishes (see onCompleted/onErrorOccurred).
const requestHeaders = new Map();
let vdownWorkerReady = null;
let vdownReadyReject = null;
const vdownWaiters = new Map();
const opfsBlobWaiters = new Map();
let vdownTaskChain = Promise.resolve();

const TYPE_MAP = {
  m3u8: 'HLS',  mpd: 'DASH', f4m: 'HDS',
  ism: 'MSS',   isml: 'MSS',
  mp4: 'MP4',   webm: 'WebM', m4v: 'MP4',
  mov: 'MOV',   mkv: 'MKV',  avi: 'AVI',
  flv: 'FLV',   ts:  'TS',   ogg: 'OGG', ogv: 'OGG',
  mp3: 'MP3',   m4a: 'M4A',  m4b: 'M4A', aac: 'AAC',
  wav: 'WAV',   flac: 'FLAC', opus: 'OPUS',
};

// Hosts to never record (server, local dev)
const SKIP_HOST = new Set(['127.0.0.1','localhost','::1']);

/**
 * Determine the stream type from a URL.
 * Returns null if this URL should be ignored.
 */
function classifyUrl(url) {
  if (typeof url !== 'string') return null;
  let pathname, hostname;
  try {
    const u = new URL(url);
    pathname = u.pathname.toLowerCase();
    hostname = u.hostname;
  } catch { return null; }

  if (SKIP_HOST.has(hostname)) return null;

  if (/\.(?:ism|isml)\/manifest\/?$/i.test(pathname)) return 'MSS';
  const extension = pathname.match(/\.([a-z0-9]+)$/i)?.[1];
  if (extension && TYPE_MAP[extension]) return TYPE_MAP[extension];
  if (/manifest\.m3u8|playlist\.m3u8/i.test(pathname)) return 'HLS';
  if (/\/hls\/.*\.(?:m3u8|ts)$/i.test(pathname)) return 'HLS';
  if (/\/dash\/.*\.mpd$/i.test(pathname)) return 'DASH';

  return null;
}

/** Guess resolution from URL string (e.g. "1080p", "720", "high") */
function guessQuality(url) {
  if (typeof url !== 'string') return null;
  const urlLower = url.toLowerCase();
  if (/4k|2160p|uhd/.test(urlLower)) return '4K';
  if (/1440p|2k|qhd/.test(urlLower)) return '1440p';
  if (/1080p|fhd|full.?hd/.test(urlLower)) return '1080p';
  if (/720p|\bhd\b/.test(urlLower)) return '720p';
  if (/480p|\bsd\b/.test(urlLower)) return '480p';
  if (/360p/.test(urlLower)) return '360p';
  if (/240p/.test(urlLower)) return '240p';
  if (/144p/.test(urlLower)) return '144p';
  if (/high/.test(urlLower)) return 'High';
  if (/medium|mid/.test(urlLower)) return 'Medium';
  if (/low/.test(urlLower)) return 'Low';
  return null;
}

/** Build a readable name from the URL path when no page title is available */
function urlName(url) {
  try {
    const u    = new URL(url);
    const parts = u.pathname.split('/').filter(Boolean);
    const seg   = parts.find(p => /\.(m3u8|mpd|f4m|ism|isml|mp4|webm|mp3|m4a|m4b|aac|wav|flac|opus)/i.test(p)) || parts[parts.length - 1] || '';
    const name  = seg.replace(/\.[a-z0-9]+$/i, '').replace(/[-_]/g, ' ').trim();
    return name || u.hostname;
  } catch { return 'Stream'; }
}

/**
 * Safely creates a URL object, falling back to the original string if URL construction fails
 * @param {string} urlString - The URL string to convert to a URL object
 * @returns {URL|string} - A URL object if successful, otherwise the original string
 */
function safeUrlObject(urlString) {
  try {
    return new URL(urlString);
  } catch (e) {
    // If URL construction fails, return the original string
    // The VDown worker's vdownSerialize function handles strings correctly
    return urlString;
  }
}

/** Normalize a URL string for equivalence comparison: ignore query, fragment, username, password, and trailing slash. */
function normalizeUrl(equivUrl, includeQuery = true) {
  try {
    const u = new URL(equivUrl);
    // Remove trailing slash from pathname if present (except for root?)
    let pathname = u.pathname;
    if (pathname.length > 1 && pathname.endsWith('/')) {
      pathname = pathname.slice(0, -1);
    }
    // A signed query string is part of the resource identity. Dropping it
    // merges distinct renditions and makes protected streams non-downloadable.
    return u.origin + pathname + (includeQuery ? u.search : '');
  } catch {
    // If URL invalid, fall back to lowercased string without query/fragment?
    // For simplicity, return the original string lowercased and strip everything after '?'
    const clean = (includeQuery ? equivUrl.split('#')[0] : equivUrl.split('?')[0].split('#')[0]).toLowerCase();
    return clean;
  }
}

function urlsEquivalent(url1, url2, includeQuery = true) {
  return normalizeUrl(url1, includeQuery) === normalizeUrl(url2, includeQuery);
}

function findEquivalentStream(streamMap, url) {
  for (const [existingUrl, stream] of streamMap) {
    if (urlsEquivalent(existingUrl, url)) {
      return stream;
    }
  }
  return null;
}

function getStreamByUrl(tabId, url) {
  const map = tabStreams.get(tabId);
  if (!map) return null;
  return findEquivalentStream(map, url);
}

function sourceVariant(url, type) {
  const container = type === 'WebM' ? 'webm' : type.toLowerCase();
  return {
    id: 'source',
    protocol: 'http',
    url,
    width: 0,
    height: 0,
    bitrate: 0,
    container
  };
}

function addStream(tabId, url, pageTitle, headers = []) {
  if (!tabId || tabId < 0) return;
  const type = classifyUrl(url);
  if (!type) return;

  if (!tabStreams.has(tabId)) tabStreams.set(tabId, new Map());
  const map = tabStreams.get(tabId);

  // Look for an existing stream with an equivalent URL (ignoring query, fragment, etc.)
  const existingStream = findEquivalentStream(map, url);
  const isNew = !existingStream;
  let streamToUpdate;

  if (existingStream) {
    // Found an equivalent stream, we'll update it
    streamToUpdate = existingStream;
  } else {
    // No equivalent stream found, create a new one
    streamToUpdate = {
      url,
      type,
      name:    pageTitle || urlName(url),
      quality: guessQuality(url),
      headers: normalizeHeaders(headers),
      variants: ['HLS', 'DASH'].includes(type) ? null : [sourceVariant(url, type)],
      parsing: false,
      ts:      Date.now(),
    };
    // Add to map using the original URL as key (for consistency with existing code)
    map.set(url, streamToUpdate);
  }

  // Update name if we now have a page title and the stream doesn't have a name yet
  // (or always update if pageTitle is provided? The original behavior was to update if pageTitle is provided)
  if (pageTitle && (!streamToUpdate.name || streamToUpdate.name === urlName(url))) {
    streamToUpdate.name = pageTitle;
  }
  // Backfill headers if this stream was first seen without them
  if ((!streamToUpdate.headers || streamToUpdate.headers.length === 0)) {
    const normalized = normalizeHeaders(headers);
    if (normalized.length) streamToUpdate.headers = normalized;
  }
  if ((!Array.isArray(streamToUpdate.variants) || streamToUpdate.variants.length === 0) &&
      !['HLS', 'DASH', 'YouTube'].includes(type)) {
    streamToUpdate.variants = [sourceVariant(url, type)];
  }

  // Enrich manifest for HLS/DASH streams if we don't have variant info yet
  // Do this for both new streams and existing streams that lack variant info
  const needsEnrichment = (type === 'HLS' || type === 'DASH') &&
                         (!streamToUpdate.variants || streamToUpdate.variants.length === 0);
  if (needsEnrichment) {
    enrichManifest(tabId, streamToUpdate);
  }

  // Update badge and persist if this is a genuinely new stream (by URL)
  // We check if the exact URL was already in the map to avoid excessive updates
  if (isNew) {
    updateBadge(tabId, map.size);
    persistStreamStore();
    // Push to popup if open
    chrome.runtime.sendMessage({ type: 'streams_updated', tabId }).catch(() => {});
  }
}

function normalizeHeaders(headers) {
  const allow = new Set(['accept', 'accept-language', 'authorization', 'cookie', 'origin', 'referer', 'user-agent']);
  const source = headers instanceof Headers ? [...headers.entries()] :
    (Array.isArray(headers) ? headers : (headers && typeof headers === 'object' ? Object.entries(headers) : []));
  return source.map(h => Array.isArray(h) ? { name: h[0], value: h[1] } : h)
    .filter(h => h?.name && h.value && allow.has(h.name.toLowerCase()))
    .map(h => [h.name, h.value]);
}

// The bundled site detectors are derived from VDown and send their already
// parsed `on_media` object through this small serde format. Consume it directly:
// it is more accurate than trying to infer a master playlist from a media
// rendition request.
function vdownDeserialize(value) {
  if (!value || typeof value !== 'object' || !value.__serde_tag) return value;
  const data = value.__serde_val;
  switch (value.__serde_tag) {
    case 'primitive': return data;
    case 'url': return data;
    case 'headers': return data || [];
    case 'array': return (data || []).map(vdownDeserialize);
    case 'some': return vdownDeserialize(data);
    case 'none': return null;
    case 'object': return Object.fromEntries(Object.entries(data || {}).map(([key, item]) => [key, vdownDeserialize(item)]));
    case 'map': return new Map((data || []).map(([key, item]) => [vdownDeserialize(key), vdownDeserialize(item)]));
    default: return null;
  }
}

function optionValue(value) { return value?.__serde_tag ? vdownDeserialize(value) : value; }

function hasResolvedQuality(stream) {
  return Array.isArray(stream?.variants) && stream.variants.some(variant => Number(variant.height) > 0);
}

function recommendedVariantId(variants, preferredEntry = null) {
  if (!Array.isArray(variants) || !variants.length) return '';
  const detectorChoice = variants.find(variant => variant.workerEntry === preferredEntry);
  if (detectorChoice) return detectorChoice.id;
  const preferred = variants.find(variant => Number(variant.height) === DEFAULT_PREFERRED_QUALITY);
  return (preferred || variants[0]).id;
}

function streamRank(stream) {
  const source = stream.source === 'detector' ? 0 : stream.type === 'HLS' || stream.type === 'DASH' ? 1 : 2;
  const best = Math.max(0, ...(stream.variants || []).map(variant => Number(variant.height) || 0));
  return [source, -best, -(Number(stream.ts) || 0)];
}

function mergeInferiorStreamDuplicates(map, preferred) {
  if (!hasResolvedQuality(preferred)) return;
  for (const [key, candidate] of map) {
    if (urlsEquivalent(key, preferred.url) || hasResolvedQuality(candidate)) continue;
    // Only merge records that describe the same visible media: same page title
    // and artwork. This avoids collapsing legitimately separate videos on a
    // page while removing the generic network record VDown has superseded.
    const sameTitle = candidate.name === preferred.name;
    const sameArtwork = Boolean(preferred.thumbnailUrl) && candidate.thumbnailUrl === preferred.thumbnailUrl;
    const isChildRendition = (preferred.variants || []).some(variant =>
      urlsEquivalent(variant.url, candidate.url) ||
      (variant.audioUrl && urlsEquivalent(variant.audioUrl, candidate.url))
    );
    if (isChildRendition || (sameTitle && sameArtwork)) map.delete(key);
  }
}

function addDetectorMedia(tabId, rawMedia, pageTitle, pageUrl) {
  const media = vdownDeserialize(rawMedia);
  const isYouTube = media?.type === 'youtube_format';
  if (!media || (!isYouTube && !['m3u8_playlist', 'mpd_playlist', 'http_playlist'].includes(media.type))) return false;
  const rawPlaylist = optionValue(media.playlist) || [];
  const playlist = Array.isArray(rawPlaylist) ? rawPlaylist :
    (Array.isArray(rawPlaylist.playlists) ? rawPlaylist.playlists : []);
  const firstVideoUrl = optionValue(optionValue(playlist[0]?.av)?.video);
  const url = isYouTube
    ? pageUrl || optionValue(media.initiator)
    : media.type === 'http_playlist'
      ? firstVideoUrl
      : optionValue(media.master_url);
  if (!url) return false;
  if (!tabStreams.has(tabId)) tabStreams.set(tabId, new Map());
  const map = tabStreams.get(tabId);
  // VDown detectors normally send the normalized rendition array. Accept the
  // parser's master-playlist object too, so a detector update can never make
  // GrabIt fall back to a single unlabelled "Source" entry.
  const variants = playlist.map((entry, index) => {
    const quality = optionValue(entry.quality) || {};
    const size = optionValue(quality.size) || {};
    const av = optionValue(entry.av) || {};
    const attributes = optionValue(entry.attributes) || {};
    const resolution = attributes.RESOLUTION || attributes.resolution || {};
    const width = Number(size.width || resolution.width || 0);
    const height = Number(size.height || resolution.height || 0);
    const video = optionValue(av.video);
    const audio = optionValue(av.audio);
    const videoUrl = isYouTube
      ? (video && typeof video === 'object' ? optionValue(video.url) : null)
      : video || optionValue(entry.url) || optionValue(entry.uri) || url;
    const audioUrl = isYouTube
      ? (audio && typeof audio === 'object' ? optionValue(audio.url) : null)
      : audio || null;
    if (isYouTube && !videoUrl && !audioUrl) return null;
    const contentLength = Number(optionValue(video?.content_length) || 0);
    const audioContentLength = Number(optionValue(audio?.content_length) || 0);
    let resolvedVideoUrl = videoUrl, resolvedAudioUrl = audioUrl;
    try {
      if (videoUrl) resolvedVideoUrl = new URL(String(videoUrl), safeUrlObject(url)).href;
    } catch (err) {
      console.warn('[GrabIt] Failed to resolve video URL:', err.message, {
        videoUrl,
        url
      });
      // Fallback to original string
    }
    try {
      if (audioUrl) resolvedAudioUrl = new URL(String(audioUrl), safeUrlObject(url)).href;
    } catch (err) {
      console.warn('[GrabIt] Failed to resolve audio URL:', err.message, {
        audioUrl,
        url
      });
      // Fallback to original string
    }
    return {
      id: media.type === 'http_playlist' ? 'source' : `${media.type}-${index}`,
      protocol: isYouTube ? 'youtube' : media.type === 'mpd_playlist' ? 'dash' : media.type === 'm3u8_playlist' ? 'hls' : 'http',
      workerEntry: isYouTube ? index : (Number.isFinite(entry.index) ? entry.index : index),
      url: resolvedVideoUrl || resolvedAudioUrl,
      audioUrl: resolvedAudioUrl,
      audioOnly: isYouTube && !resolvedVideoUrl,
      contentLength,
      audioContentLength,
      size: contentLength + audioContentLength || null,
      width, height, bitrate: Number(optionValue(quality.bitrate) || attributes.BANDWIDTH || attributes.bandwidth || 0),
      codecs: '', container: optionValue(entry.demuxer) || 'mp4'
    };
  }).filter(Boolean).sort((a, b) => b.height - a.height || b.bitrate - a.bitrate);
  if (!variants.length && media.type === 'http_playlist') {
    variants.push(sourceVariant(url, classifyUrl(url) || 'MP4'));
  }
  const streamType = isYouTube ? 'YouTube' :
    media.type === 'mpd_playlist' ? 'DASH' :
      media.type === 'm3u8_playlist' ? 'HLS' :
        classifyUrl(url) || 'MP4';
  // VDown's deduplication rule: once a master playlist is known, discard the
  // child rendition entries discovered from the network. They are not separate
  // videos and were the source of GrabIt's duplicate cards.
  const childUrls = variants.flatMap(variant => [variant.url, variant.audioUrl]).filter(Boolean);
  for (const [key, candidate] of map) {
    const candidateVariants = candidate.variants || [];
    const isSamePlaylist = candidate.type === streamType &&
      candidateVariants.some(variant => childUrls.some(childUrl => urlsEquivalent(childUrl, variant.url)));
    if (!urlsEquivalent(key, url) && (childUrls.some(childUrl => urlsEquivalent(childUrl, candidate.url)) || isSamePlaylist)) map.delete(key);
  }
  const existing = map.get(url);
  const rawPreferredEntry = optionValue(media.prefered_entry);
  const preferredEntry = Number(rawPreferredEntry);
  map.set(url, {
    url, type: streamType, name: optionValue(media.title) || pageTitle || urlName(url),
    duration: optionValue(media.duration) || 'unknown',
    quality: null, headers: normalizeHeaders(optionValue(media.sent_headers)), variants, parsing: false, ts: Date.now(),
    isYoutube: Boolean(optionValue(media.is_youtube)),
    // A detector does not always provide artwork. Preserve the page poster and
    // an already generated VDown preview when it re-announces this media.
    thumbnailUrl: optionValue(media.thumbnail_url) || existing?.thumbnailUrl || null,
    previewFile: existing?.previewFile || null, previewUrl: null,
    source: 'detector',
    preferredEntry: rawPreferredEntry == null || !Number.isFinite(preferredEntry) ? null : preferredEntry,
    recommendedVariantId: recommendedVariantId(variants, preferredEntry),
    manifestError: variants.length ? null : 'The site exposed no downloadable variants.'
  });
  mergeInferiorStreamDuplicates(map, map.get(url));
  updateBadge(tabId, map.size);
  persistStreamStore();
  chrome.runtime.sendMessage({ type: 'streams_updated', tabId }).catch(() => {});
  return !existing;
}

function attributes(line) {
  const out = {};
  line.replace(/([A-Z0-9-]+)=((?:\"[^\"]*\")|[^,]*)/gi, (_, k, v) => { out[k] = v.replace(/^\"|\"$/g, ''); return _; });
  return out;
}

function mimeFromCodecs(codecs = '') {
  return /vp9|vp09|av01/i.test(codecs) ? 'webm' : 'mp4';
}

function parseHlsMaster(text, masterUrl) {
  const lines = text.split(/\r?\n/).map(line => line.trim());
  const audioGroups = new Map();
  for (const line of lines) {
    if (!line.startsWith('#EXT-X-MEDIA:')) continue;
    const a = attributes(line.slice(13));
    // FIX: `a.GROUP-ID` is invalid property access (parsed as `a.GROUP - ID`,
    // throwing "ID is not defined"). Bracket notation is required because
    // GROUP-ID contains a hyphen.
    if (a.TYPE === 'AUDIO' && a['GROUP-ID'] && a.URI && (!audioGroups.has(a['GROUP-ID']) || a.DEFAULT === 'YES'))
      audioGroups.set(a['GROUP-ID'], new URL(a.URI, safeUrlObject(masterUrl)).href);
  }
  const variants = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('#EXT-X-STREAM-INF:')) continue;
    const a = attributes(lines[i].slice(18));
    const uri = lines.slice(i + 1).find(x => x && !x.startsWith('#'));
    if (!uri) continue;
    const [width, height] = (a.RESOLUTION || 'x').split('x').map(Number);
    variants.push({ id: `hls-${variants.length}`, protocol: 'hls', url: new URL(uri.trim(), safeUrlObject(masterUrl)).href,
      audioUrl: audioGroups.get(a.AUDIO) || null, width: width || 0, height: height || 0,
      bitrate: Number(a.BANDWIDTH || a['AVERAGE-BANDWIDTH'] || 0), codecs: a.CODECS || '', container: mimeFromCodecs(a.CODECS) });
  }
  return variants;
}

function parseDashMpd(text, masterUrl) {
  const variants = [];
  const attrs = s => Object.fromEntries([...s.matchAll(/([\w:-]+)=[\"']([^\"']*)[\"']/g)].map(m => [m[1], m[2]]));
  let setIndex = 0;
  for (const match of text.matchAll(/<AdaptationSet\b([^>]*)>([\s\S]*?)<\/AdaptationSet>/gi)) {
    const set = attrs(match[1]), body = match[2], mime = set.mimeType || '';
    if (!mime.startsWith('video/')) { setIndex++; continue; }
    let index = 0;
    for (const repMatch of body.matchAll(/<Representation\b([^>]*)(?:\/>|>([\s\S]*?)<\/Representation>)/gi)) {
      const rep = attrs(repMatch[1]), repBody = repMatch[2] || '';
      const base = repBody.match(/<BaseURL[^>]*>\s*([^<]+)\s*<\/BaseURL>/i)?.[1] || body.match(/<BaseURL[^>]*>\s*([^<]+)\s*<\/BaseURL>/i)?.[1];
      variants.push({ id: `dash-${setIndex}-${index++}`, protocol: 'dash', representationId: rep.id,
        workerEntry: variants.length,
        url: base ? new URL(base, safeUrlObject(masterUrl)).href : safeUrlObject(masterUrl), width: Number(rep.width || set.width || 0), height: Number(rep.height || set.height || 0),
        bitrate: Number(rep.bandwidth || 0), codecs: rep.codecs || set.codecs || '', container: mime.includes('webm') ? 'webm' : 'mp4' });
    }
    setIndex++;
  }
  return variants;
}

async function enrichManifest(tabId, stream) {
  if (stream.parsing) return;
  stream.parsing = true;
  try {
    const response = await fetch(safeUrlObject(stream.url), { headers: Object.fromEntries(stream.headers), credentials: 'include' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const text = await response.text();
    const variants = stream.type === 'HLS' ? parseHlsMaster(text, stream.url) : parseDashMpd(text, stream.url);
    // A media playlist is a valid single-quality HLS source.
    stream.variants = variants.length ? variants.sort((a, b) => b.height - a.height || b.bitrate - a.bitrate) :
      stream.type === 'HLS' ? [{ id: 'hls-source', protocol: 'hls', url: stream.url, width: 0, height: 0, bitrate: 0, codecs: '', container: 'mp4' }] : [];
    stream.recommendedVariantId = recommendedVariantId(stream.variants, stream.preferredEntry);
    if (variants.length) {
      const childUrls = new Set(variants.flatMap(variant => [variant.url, variant.audioUrl]).filter(Boolean));
      const map = tabStreams.get(tabId);
      for (const [key, candidate] of map || []) {
        if (key === stream.url) continue;
        // Check if candidate's URL is equivalent to any of the childUrls
        if ([...childUrls].some(childUrl => urlsEquivalent(candidate.url, childUrl))) {
          map.delete(key);
        }
      }
      if (map) mergeInferiorStreamDuplicates(map, stream);
      stream.previewUrl = null;
    }
  } catch (error) {
    stream.manifestError = error.message;
    // If we cannot fetch the manifest, assume it's a media playlist and use it as a single variant (for HLS only)
    if (stream.type === 'HLS') {
      stream.variants = [{ id: 'hls-source', protocol: 'hls', url: stream.url, width: 0, height: 0, bitrate: 0, codecs: '', container: 'mp4' }];
    } else {
      stream.variants = [];
    }
  } finally {
    stream.parsing = false;
    persistStreamStore();
    chrome.runtime.sendMessage({ type: 'streams_updated', tabId }).catch(() => {});
  }
}

function updateBadge(tabId, count) {
  const text = count > 0 ? String(count) : '';
  chrome.action.setBadgeText({ text, tabId }).catch(() => {});
  if (count > 0) chrome.action.setBadgeBackgroundColor({ color: '#7c3aed', tabId }).catch(() => {});
}

async function evaluateVdownQjs(data, sender) {
  const uid = typeof data?.uid === 'string' ? data.uid : '';
  const reply = async (result) => {
    if (!uid || sender.tab?.id == null || !Number.isInteger(sender.frameId)) return;
    let payload;
    try { payload = JSON.stringify({ ...result, uid }); }
    catch { payload = JSON.stringify({ error: 'YouTube player result is not JSON serializable', uid }); }
    await chrome.tabs.sendMessage(sender.tab.id, {
      channel: 7,
      msg: { name: 'qjs_result', data: payload }
    }, { frameId: sender.frameId });
  };
  const host = (() => {
    try { return new URL(sender.url).hostname.toLowerCase(); }
    catch { return ''; }
  })();
  if (sender.id !== chrome.runtime.id || !host.endsWith('youtube.com') ||
      (host !== 'youtube.com' && !host.endsWith('.youtube.com'))) {
    return;
  }
  if (!uid || uid.length > 128 || typeof data?.code !== 'string' || data.code.length > 1_000_000) {
    await reply({ error: 'Invalid YouTube player script request' });
    return;
  }

  let runtime;
  let context;
  try {
    const QuickJS = await getQuickJS();
    const deadline = Date.now() + 5000;
    runtime = QuickJS.newRuntime({
      memoryLimitBytes: 32 * 1024 * 1024,
      maxStackSizeBytes: 512 * 1024,
      interruptHandler: () => Date.now() > deadline
    });
    context = runtime.newContext();
    const result = context.evalCode(data.code);
    if (result.error) {
      const error = context.dump(result.error);
      result.error.dispose();
      await reply({ error: `${error.name || 'Error'}: ${error.message || String(error)}` });
      return;
    }

    const value = context.dump(result.value);
    result.value.dispose();
    await reply({ success: value });
  } catch (error) {
    await reply({ error: error?.message || String(error) });
  } finally {
    context?.dispose();
    runtime?.dispose();
  }
}


function isYouTubePlaybackChunk(url) {
  try {
    const parsed = new URL(url);
    return parsed.hostname.endsWith('.googlevideo.com') && parsed.pathname === '/videoplayback';
  } catch {
    return false;
  }
}

// ── webRequest listeners — network-level stream detection ─────────────────────
const STREAM_URL_PATTERNS = [
  '*://*/*.m3u8', '*://*/*.m3u8?*',
  '*://*/*.mpd',  '*://*/*.mpd?*',
  '*://*/*.f4m*',
  '*://*/*.ism/Manifest*', '*://*/*.isml/Manifest*',
  '*://*/*.ism/manifest*', '*://*/*.isml/manifest*',
  '*://*/*.mp3*', '*://*/*.m4a*', '*://*/*.m4b*',
  '*://*/*.aac*', '*://*/*.wav*', '*://*/*.flac*', '*://*/*.opus*',
  '*://*/*.mp4',  '*://*/*.mp4?*',
  '*://*/*.webm', '*://*/*.webm?*',
  '*://*/*.mkv',  '*://*/*.mkv?*',
  '*://*/*.m4v',  '*://*/*.m4v?*',
  '*://*/*.mov',  '*://*/*.mov?*',
  '*://*/*.flv',  '*://*/*.flv?*',
  '*://*/manifest.m3u8*',
  '*://*/playlist.m3u8*',
  '*://*/hls/*.m3u8*',
  '*://*/dash/*.mpd*',
  // Added for Instagram and other CDNs with deeper paths - 2 levels
  '*://*/*/*.mp4',  '*://*/*/*.mp4?*',
  '*://*/*/*.webm', '*://*/*/*.webm?*',
  '*://*/*/*.m4v',  '*://*/*/*.m4v?*',
  '*://*/*/*.mov',  '*://*/*/*.mov?*',
  '*://*/*/*.flv',  '*://*/*/*.flv?*',
  // Added for Instagram and other CDNs with deeper paths - 3 levels
  '*://*/*/*/*.mp4',  '*://*/*/*/*.mp4?*',
  '*://*/*/*/*.webm', '*://*/*/*/*.webm?*',
  '*://*/*/*/*.m4v',  '*://*/*/*/*.m4v?*',
  '*://*/*/*/*.mov',  '*://*/*/*/*.mov?*',
  '*://*/*/*/*.flv',  '*://*/*/*/*.flv?*',
  // Added for Instagram and other CDNs with deeper paths - 4 levels
  '*://*/*/*/*/*.mp4',  '*://*/*/*/*/*.mp4?*',
  '*://*/*/*/*/*.webm', '*://*/*/*/*/*.webm?*',
  '*://*/*/*/*/*.m4v',  '*://*/*/*/*/*.m4v?*',
  '*://*/*/*/*/*.mov',  '*://*/*/*/*/*.mov?*',
  '*://*/*/*/*/*.flv',  '*://*/*/*/*/*.flv?*',
];

// Broad capture across every request, used to (a) supply headers to the
// content-type based CDN detector in onHeadersReceived, and (b) evicted in
// onCompleted/onErrorOccurred below so this map cannot grow unbounded.
chrome.webRequest.onSendHeaders.addListener(
  (details) => { if (details.tabId >= 0) requestHeaders.set(details.requestId, details.requestHeaders || []); },
  { urls: ['<all_urls>'], types: ['xmlhttprequest', 'media', 'other'] }, ['requestHeaders', 'extraHeaders']
);

// FIX: extension-pattern based detection used to run on onBeforeRequest,
// which fires BEFORE onSendHeaders — so details.requestHeaders (or a lookup
// into the map above) was always empty at that point, and detected streams
// never got their referer/origin/cookie/auth headers. Detecting on
// onSendHeaders instead means the headers for *this* request are already
// available directly on `details`, with no timing gap.
chrome.webRequest.onSendHeaders.addListener(
  (details) => {
    if (details.tabId < 0) return;
    chrome.tabs.get(details.tabId)
      .then(tab => addStream(details.tabId, details.url, tab?.title || '', details.requestHeaders))
      .catch(() => addStream(details.tabId, details.url, '', details.requestHeaders));
  },
  { urls: STREAM_URL_PATTERNS },
  ['requestHeaders', 'extraHeaders']
);

// FIX: requestHeaders entries were never removed, leaking one entry per
// network request (on every site, not just media requests) for the entire
// lifetime of the service worker. Evict once a request finishes — by then
// both onSendHeaders and onHeadersReceived have already read what they need.
function cleanupRequestHeaders(details) { requestHeaders.delete(details.requestId); }
chrome.webRequest.onCompleted.addListener(cleanupRequestHeaders, { urls: ['<all_urls>'], types: ['xmlhttprequest', 'media', 'other'] });
chrome.webRequest.onErrorOccurred.addListener(cleanupRequestHeaders, { urls: ['<all_urls>'], types: ['xmlhttprequest', 'media', 'other'] });

// Many CDNs hide the extension in a signed URL. Content-Type lets those streams
// enter the same manifest pipeline as ordinary .m3u8/.mpd URLs.
chrome.webRequest.onHeadersReceived.addListener((details) => {
  if (details.tabId < 0 || isYouTubePlaybackChunk(details.url)) return;
  const contentType = (details.responseHeaders || []).find(h => h.name?.toLowerCase() === 'content-type')?.value?.toLowerCase() || '';
  let type = null;
  if (/mpegurl|vnd\.apple\.mpegurl/.test(contentType)) type = 'HLS';
  else if (/dash\+xml/.test(contentType)) type = 'DASH';
  else if (/f4m\+xml/.test(contentType)) type = 'HDS';
  else if (/vnd\.ms-sstr\+xml/.test(contentType)) type = 'MSS';
  else if (/audio\/mpeg/.test(contentType)) type = 'MP3';
  else if (/audio\/aac/.test(contentType)) type = 'AAC';
  else if (/audio\/(mp4|x-m4a)/.test(contentType)) type = 'M4A';
  else if (/audio\/(wav|x-wav)/.test(contentType)) type = 'WAV';
  else if (/audio\/flac/.test(contentType)) type = 'FLAC';
  else if (/audio\/ogg/.test(contentType)) type = 'OGG';
  else if (/^video\//.test(contentType)) type = 'MP4';
  if (!type || classifyUrl(details.url)) return;
  if (!tabStreams.has(details.tabId)) tabStreams.set(details.tabId, new Map());
  const map = tabStreams.get(details.tabId);

  // Check for exact match first (existing behavior)
  let stream = map.get(details.url);
  let isNew = false;

  // If no exact match, look for equivalent stream
  if (!stream) {
    stream = findEquivalentStream(map, details.url);
    // If we found an equivalent stream, we'll update it instead of creating new
    if (stream) {
      // Update headers if this stream was first seen without them
      if ((!stream.headers || stream.headers.length === 0)) {
        const normalized = normalizeHeaders(requestHeaders.get(details.requestId));
        if (normalized.length) stream.headers = normalized;
      }
    } else {
      // No equivalent stream found, create a new one
      stream = { url: details.url, type, name: urlName(details.url), quality: null,
        headers: normalizeHeaders(requestHeaders.get(details.requestId)),
        variants: ['HLS', 'DASH'].includes(type) ? null : [sourceVariant(details.url, type)],
        parsing: false, ts: Date.now() };
      // Add to map using the original URL as key
      map.set(details.url, stream);
      isNew = true;
    }
  }

  chrome.tabs.get(details.tabId).then(tab => {
    // Update name if we now have a better page title
    if (tab?.title && (!stream.name || stream.name === urlName(details.url))) {
      stream.name = tab?.title;
    }
    updateBadge(details.tabId, map.size);
    persistStreamStore();
    // Enrich manifest for HLS/DASH streams if we don't have variant info yet
    if ((type === 'HLS' || type === 'DASH') &&
        (!stream.variants || stream.variants.length === 0)) {
      enrichManifest(details.tabId, stream);
    }
    chrome.runtime.sendMessage({ type: 'streams_updated', tabId: details.tabId }).catch(() => {});
  }).catch(() => {});
}, { urls: ['<all_urls>'], types: ['xmlhttprequest', 'media', 'other'] }, ['responseHeaders', 'extraHeaders']);

// ── Tab lifecycle ─────────────────────────────────────────────────────────────
chrome.tabs.onRemoved.addListener((tabId) => {
  tabStreams.delete(tabId);
  persistStreamStore();
});

// A tab id can survive SPA or normal navigation. Never show/download media
// discovered on the previous document.
chrome.webNavigation.onCommitted.addListener(({ tabId, frameId, transitionType }) => {
  if (frameId !== 0 || transitionType === 'auto_subframe') return;
  tabStreams.delete(tabId);
  updateBadge(tabId, 0);
  persistStreamStore();
  chrome.runtime.sendMessage({ type: 'streams_updated', tabId }).catch(() => {});
}, { url: [{ schemes: ['http', 'https'] }] });

// YouTube changes videos with history-state navigation without committing a
// new document. Discard its old decoded formats before the detector announces
// media for the new route.
chrome.webNavigation.onHistoryStateUpdated.addListener(({ tabId, frameId }) => {
  if (frameId !== 0) return;
  const streams = tabStreams.get(tabId);
  if (!streams) return;
  for (const [url, stream] of streams) {
    if (stream.type === 'YouTube') streams.delete(url);
  }
  if (streams.size === 0) tabStreams.delete(tabId);
  updateBadge(tabId, streams.size);
  persistStreamStore();
  chrome.runtime.sendMessage({ type: 'streams_updated', tabId }).catch(() => {});
}, { url: [{ hostSuffix: 'youtube.com', schemes: ['https'] }] });

// Tab lifecycle is no longer needed for cookie extraction

// ── DOM scanner (injected on demand when popup opens) ────────────────────────
// Runs in the page context to find <video src>, <source src>, and data attributes
// that point to media — catches streams loaded before webRequest was active.
function domScannerScript() {
  const STREAM_RE = /\.(m3u8|mpd|f4m|mp4|webm|mkv|m4v|mov|flv|avi|ogg|mp3|m4a|m4b|aac|wav|flac|opus)(\?|#|$)|\.(ism|isml)\/manifest\/?(\?|#|$)/i;
  const seen = new Set();
  const found = [];

  const check = (src) => {
    if (!src || seen.has(src)) return;
    seen.add(src);
    // Resolve relative URLs
    try { src = new URL(src, location.href).href; } catch { return; }
    if (STREAM_RE.test(src)) found.push({ url: src, pageTitle: document.title });
  };

  document.querySelectorAll('video, audio, source').forEach(el => {
    check(el.src || el.currentSrc || el.getAttribute('src') || '');
  });
  document.querySelectorAll('[data-src],[data-video-src],[data-hls-url],[data-m3u8],[data-url]').forEach(el => {
    check(el.dataset.src || el.dataset.videoSrc || el.dataset.hlsUrl || el.dataset.m3u8 || el.dataset.url || '');
  });
  // Scan inline JSON / script tags for m3u8/mpd URLs (e.g. Next.js __NEXT_DATA__)
  document.querySelectorAll('script[type="application/json"], script#__NEXT_DATA__').forEach(el => {
    const text = el.textContent || '';
    const rx = /https?:\/\/[^\s"'<>]+?\.(?:m3u8|mpd|f4m|mp4|webm|mkv|m4v|mov|flv|avi|ogg|mp3|m4a|m4b|aac|wav|flac|opus)(?:[?#][^\s"'<>]*)?|https?:\/\/[^\s"'<>]+?\.(?:ism|isml)\/manifest(?:[?#][^\s"'<>]*)?/gi;
    let m;
    while ((m = rx.exec(text)) !== null) check(m[0]);
  });

  // Match VDown's initial card state: show the page/video artwork immediately,
  // then replace it with a short generated preview once the pointer enters it.
  const video = document.querySelector('video');
  const image = document.querySelector(
    'meta[property="og:image"],meta[name="twitter:image"],link[rel="image_src"],link[rel="thumbnail"],link[as="image"]'
  );
  const thumbnailUrl = video?.poster || image?.content || image?.href || '';
  return { streams: found, thumbnailUrl };
}

async function scanDomOfTab(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: domScannerScript,
    });
    const scan = results?.[0]?.result || [];
    // Older injected scanners returned the array directly. Keep accepting it
    // so an already-open page is never made incompatible by this UI update.
    const found = Array.isArray(scan) ? scan : (scan.streams || []);
    found.forEach(({ url, pageTitle }) => addStream(tabId, url, pageTitle));
    const thumbnailUrl = Array.isArray(scan) ? '' : scan.thumbnailUrl;
    if (thumbnailUrl) {
      const streams = tabStreams.get(tabId);
      let changed = false;
      for (const stream of streams?.values() || []) {
        if (!stream.thumbnailUrl) { stream.thumbnailUrl = thumbnailUrl; changed = true; }
      }
      if (changed) {
        for (const stream of [...streams.values()]) mergeInferiorStreamDuplicates(streams, stream);
        updateBadge(tabId, streams.size);
        persistStreamStore();
      }
    }
  } catch {} // may fail on chrome:// pages — ignore
}



const DOWNLOAD_NOTIFICATION_TARGETS = 'grabit_download_notification_targets_v1';
const GRABIT_NATIVE_HOST = 'com.grabit.native';
let downloadNotificationSocket = null;
let downloadNotificationReconnect = null;
let downloadNotificationKeepalive = null;
let nativeHostPort = null;
let nativeServerToken = null;
let nativeRequestSequence = 0;
const nativeRequests = new Map();

function startNativeServer() {
  return new Promise((resolve, reject) => {
    try {
      if (!nativeHostPort) {
        nativeHostPort = chrome.runtime.connectNative(GRABIT_NATIVE_HOST);
        nativeHostPort.onMessage.addListener(response => {
          const pending = nativeRequests.get(String(response?.id));
          if (!pending) return;
          clearTimeout(pending.timeout);
          nativeRequests.delete(String(response.id));
          if (response.ok && response.token) {
            nativeServerToken = response.token;
            pending.resolve(response.token);
          }
          else pending.reject(new Error(response?.error || 'Native host could not start the GrabIt server.'));
        });
        nativeHostPort.onDisconnect.addListener(() => {
          const reason = chrome.runtime.lastError?.message || 'Native host disconnected.';
          nativeHostPort = null;
          nativeServerToken = null;
          for (const pending of nativeRequests.values()) {
            clearTimeout(pending.timeout);
            pending.reject(new Error(reason));
          }
          nativeRequests.clear();
        });
      }

      const id = String(++nativeRequestSequence);
      const timeout = setTimeout(() => {
        nativeRequests.delete(id);
        reject(new Error('Timed out while starting the GrabIt server.'));
      }, 65000);
      nativeRequests.set(id, { resolve, reject, timeout });
      nativeHostPort.postMessage({ id, command: 'start' });
    } catch (error) {
      reject(new Error(`GrabIt native host is unavailable: ${error.message}`));
    }
  });
}

async function serverFetch(url, options = {}, { startIfNeeded = true } = {}) {
  const token = startIfNeeded
    ? await startNativeServer()
    : nativeServerToken;
  if (!token) throw new Error('GrabIt server is offline; open the extension to start it.');
  const headers = new Headers(options.headers || {});
  headers.set('Authorization', `Bearer ${token}`);
  return fetch(url, { ...options, headers });
}

async function openDownloadNotificationTarget(notificationId, action) {
  try {
    const stored = await chrome.storage.local.get(DOWNLOAD_NOTIFICATION_TARGETS);
    const target = stored[DOWNLOAD_NOTIFICATION_TARGETS]?.[notificationId];
    if (!target) return;
    const response = await serverFetch(`http://127.0.0.1:7272/download/${action === 'open_file' ? 'open-file' : 'open-folder'}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(action === 'open_file'
        ? { filePath: target.file }
        : { folderPath: target.folder, filePath: target.file })
    }, { startIfNeeded: false });
    if (!response.ok) throw new Error(`Open target request failed (${response.status}): ${await response.text()}`);
  } catch (error) {
    console.warn('[Download notification] Could not open completed download:', error.message);
  }
}

chrome.notifications.onButtonClicked.addListener((notificationId, buttonIndex) => {
  void openDownloadNotificationTarget(notificationId, buttonIndex === 0 ? 'open_file' : 'open_folder');
});

chrome.notifications.onClicked.addListener(notificationId => {
  void openDownloadNotificationTarget(notificationId, 'open_file');
});

chrome.notifications.onClosed.addListener(notificationId => {
  chrome.storage.local.get(DOWNLOAD_NOTIFICATION_TARGETS).then(stored => {
    const targets = stored[DOWNLOAD_NOTIFICATION_TARGETS] || {};
    if (!targets[notificationId]) return;
    delete targets[notificationId];
    return chrome.storage.local.set({ [DOWNLOAD_NOTIFICATION_TARGETS]: targets });
  }).catch(error => console.warn('[Download notification] Could not clear notification target:', error.message));
});

async function showDownloadNotification(message) {
  try {
    const response = await serverFetch('http://127.0.0.1:7272/settings', {}, { startIfNeeded: false });
    if (!response.ok) throw new Error(`Settings request failed (${response.status})`);
    const settings = await response.json();
    if (settings.app?.notificationsEnabled === false) return;

    const notificationId = message.type === 'download_video_complete'
      ? `vid_${message.id}_${message.position || 0}_${message.videoId}`
      : `dl_${message.id}`;
    const targets = (await chrome.storage.local.get(DOWNLOAD_NOTIFICATION_TARGETS))[DOWNLOAD_NOTIFICATION_TARGETS] || {};
    targets[notificationId] = { file: message.file || '', folder: message.folder || '' };
    await chrome.storage.local.set({ [DOWNLOAD_NOTIFICATION_TARGETS]: targets });

    const channelName = String(message.channelName || message.title || 'YouTube').slice(0, 100);
    const title = message.type === 'download_video_complete' ? channelName : 'Download complete';
    const body = message.type === 'download_video_complete'
      ? `${channelName} video is downloaded successfully.`
      : `${channelName} video is downloaded successfully.`;
    chrome.notifications.create(notificationId, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title,
      message: body,
      buttons: [{ title: 'Open file' }, { title: 'Open folder' }],
      priority: 1
    }, createdId => {
      if (chrome.runtime.lastError) {
        console.warn('[Download notification] Could not create notification:', chrome.runtime.lastError.message);
      }
    });
  } catch (error) {
    console.warn('[Download notification] Could not notify about completed download:', error.message);
  }
}

function connectDownloadNotifications(token) {
  if (downloadNotificationSocket &&
      [WebSocket.OPEN, WebSocket.CONNECTING].includes(downloadNotificationSocket.readyState)) return;
  try {
    const socket = new WebSocket('ws://127.0.0.1:7272', [`grabit-auth-${token}`]);
    downloadNotificationSocket = socket;
    socket.onopen = () => {
      clearTimeout(downloadNotificationReconnect);
      clearInterval(downloadNotificationKeepalive);
      downloadNotificationKeepalive = setInterval(() => {
        if (socket.readyState === WebSocket.OPEN) socket.send('keepalive');
      }, 20000);
    };
    socket.onmessage = event => {
      try {
        const message = JSON.parse(event.data);
        if (message.type === 'download_video_complete' ||
            (message.type === 'download_complete' &&
             message.platform === 'youtube' &&
             !message.action?.startsWith('download_playlist'))) {
          void showDownloadNotification(message);
        }
      } catch (error) {
        console.warn('[Download notification] Could not process server event:', error.message);
      }
    };
    socket.onclose = () => {
      clearInterval(downloadNotificationKeepalive);
      downloadNotificationKeepalive = null;
      if (downloadNotificationSocket === socket) downloadNotificationSocket = null;
      downloadNotificationReconnect = setTimeout(() => connectDownloadNotifications(token), 5000);
    };
    socket.onerror = () => socket.close();
  } catch (error) {
    console.warn('[Download notification] Could not connect to GrabIt server:', error.message);
    downloadNotificationReconnect = setTimeout(() => connectDownloadNotifications(token), 5000);
  }
}

// Browser downloads continue after the extension worker sleeps. Reflect their
// authoritative lifecycle in the same queue used by server-backed downloads.
chrome.downloads.onChanged.addListener(async delta => {
  const job = [...offlineStreamJobs.values()].find(item => item.browserDownloadId === delta.id);
  if (!job) return;
  const patch = {};
  if (delta.bytesReceived?.current != null || delta.totalBytes?.current != null) {
    const received = delta.bytesReceived?.current ?? job.receivedBytes ?? 0;
    const total = delta.totalBytes?.current ?? job.totalBytes ?? 0;
    const elapsedSeconds = Math.max(1, (Date.now() - (job.createdAt || Date.now())) / 1000);
    const speedBps = received > 0 ? received / elapsedSeconds : 0;
    const etaSeconds = speedBps > 0 && total > received ? Math.ceil((total - received) / speedBps) : null;
    const formatBytes = bytes => bytes >= 1024 * 1024
      ? `${(bytes / 1024 / 1024).toFixed(1)} MB`
      : bytes >= 1024
        ? `${(bytes / 1024).toFixed(1)} KB`
        : `${bytes} B`;
    const formatEta = seconds => seconds >= 3600
      ? `${Math.ceil(seconds / 3600)}h`
      : seconds >= 60
        ? `${Math.ceil(seconds / 60)}m`
        : `${seconds}s`;
    patch.receivedBytes = received; patch.totalBytes = total;
    patch.progress = {
      percent: total > 0 ? Math.round(received * 100 / total) : job.progress?.percent || 100,
      detail: speedBps > 0
        ? `${formatBytes(speedBps)}/s${etaSeconds != null ? ` · ETA ${formatEta(etaSeconds)}` : ''}`
        : 'Saving…',
      speed: speedBps > 0 ? `${formatBytes(speedBps)}/s` : null,
      eta: etaSeconds != null ? formatEta(etaSeconds) : null
    };
  }
  if (delta.error?.current) {
    patch.status = 'failed';
    patch.error = delta.error.current;
  }
  if (delta.state?.current === 'complete') {
    const [item] = await chrome.downloads.search({ id: delta.id });
    if (!item?.filename || item.fileSize === 0) {
      patch.status = 'failed';
      patch.error = 'Chrome saved an empty stream file.';
    } else {
      patch.status = 'complete';
      patch.progress = { percent: 100, detail: 'Saved to Streams' };
      patch.file = item.filename;
    }
  }
  if (delta.state?.current === 'interrupted') {
    if (job.cancelRequested) {
      patch.status = 'cancelled';
      patch.error = null;
      patch.progress = { percent: 0, detail: 'Cancelled' };
    } else {
      patch.status = 'failed';
      patch.error = delta.error?.current || 'Download interrupted';
    }
  }
  updateOfflineJob(job.id, patch);
  if (delta.state?.current === 'complete' || delta.state?.current === 'interrupted' || delta.error?.current) {
    revokeWorkerBlobUrl(job.blobUrl);
    updateOfflineJob(job.id, { blobUrl: null });
  }
});

// VDown's browser-only worker is vendored separately so its large generated
// LibAV bundle is not duplicated in this source file. It uses this exact channel.
const vdownChannel = new BroadcastChannel('worker_service');
// vdownChannel.addEventListener('message', event => {
//   if (event.data?.channel !== 3) return;

// -------------------------------------------------------
vdownChannel.addEventListener('message', event => {
  if (event.data?.channel !== 3) return;

  const message = event.data.msg;
  if (message?.name === 'worker_host_error') {
    const error = message.data?.error || 'The stream worker stopped unexpectedly. Retry the download.';
    vdownReadyReject?.(new Error(error));
    vdownWorkerReady = null;
    for (const [downloadId, waiter] of vdownWaiters) {
      vdownWaiters.delete(downloadId);
      waiter.reject(new Error(error));
    }
    return;
  }
  if (message?.name === 'blob_url_from_file') {
    const waiter = opfsBlobWaiters.get(message.data?.request_id);
    if (!waiter) return;
    opfsBlobWaiters.delete(message.data.request_id);
    message.data?.blob_url ? waiter.resolve(message.data.blob_url) : waiter.reject(new Error(message.data?.error || 'Could not prepare the stream file for download.'));
    return;
  }
  const id = message?.data?.download_id;
  if (message?.name === 'download_progress' && id) {
    const waiter = vdownWaiters.get(id);
    waiter?.onProgress?.(message.data.progress);
    const job = [...offlineStreamJobs.values()].find(item => item.workerDownloadId === id);
    if (job) notifyStreamProgress(job.tabId, job.url, message.data.progress);
  }
//   if ((message?.name === 'download_result' || message?.name === 'download_error') && id) {
//     const waiter = vdownWaiters.get(id);
//     if (!waiter) return;
//     vdownWaiters.delete(id);
//     // message.name === 'download_result' ? waiter.resolve(message.data) : waiter.reject(new Error(message.data.error || 'LibAV worker failed'));
//     if (message.name === 'download_result') {
//   waiter.resolve(message.data);
// } else {
//   const error = message.data?.error;

//   console.error('[GrabIt] LibAV worker error:', {
//     downloadId: id,
//     rawMessage: message,
//     error,
//     errorType: typeof error
//   });

//   waiter.reject(
//     new Error(
//       typeof error === 'string'
//         ? error
//         : error?.message
//           ? error.message
//           : error?.details
//             ? error.details
//             : JSON.stringify(error) || 'LibAV worker failed'
//     )
//   );
// }
//   }

// -------------------------------------------------------
if (
  (message?.name === 'download_result' ||
   message?.name === 'download_error') &&
  id
) {
  const waiter = vdownWaiters.get(id);
  if (!waiter) {
    console.warn('[GrabIt] Received a final worker message for an unknown download:', {
      downloadId: id,
      name: message.name
    });
    return;
  }

  vdownWaiters.delete(id);

  if (message.name === 'download_result') {
    waiter.resolve(message.data);
    return;
  }

  const rawError = message.data?.error;
  let errorText = 'LibAV worker failed.';

  if (typeof rawError === 'string' && rawError.trim()) {
    errorText = rawError;
  } else if (rawError?.message) {
    errorText = rawError.message;
  } else if (rawError?.details) {
    errorText = rawError.details;
  } else if (message.data?.ending_reason) {
    errorText =
      typeof message.data.ending_reason === 'string'
        ? message.data.ending_reason
        : message.data.ending_reason?.message ||
          message.data.ending_reason?.details ||
          JSON.stringify(message.data.ending_reason);
  } else {
    try {
      errorText = JSON.stringify(message.data);
    } catch (stringifyErr) {
      console.error('[GrabIt] Failed to stringify worker message:', stringifyErr);
      // errorText retains its current value from earlier assignments
    }
  }

  console.error('[GrabIt] LibAV worker download failed:', { downloadId: id, error: errorText });

  waiter.reject(new Error(errorText));
}
// -------------------------------------------------------


});

function vdownSerialize(value) {
  if (value instanceof URL) return { __serde_tag: 'url', __serde_val: value.href };
  if (value instanceof Headers) return { __serde_tag: 'headers', __serde_val: [...value.entries()] };
  if (Array.isArray(value)) return { __serde_tag: 'array', __serde_val: value.map(vdownSerialize) };
  if (value === null || typeof value !== 'object') return { __serde_tag: 'primitive', __serde_val: value };
  const output = {}; for (const [key, item] of Object.entries(value)) output[key] = vdownSerialize(item);
  return { __serde_tag: 'object', __serde_val: output };
}

async function ensureStreamWorkerHost() {
  // VDown runs LibAV in an offscreen document. A Manifest V3 service worker is
  // short-lived and is not a reliable place to own a dedicated worker.
  if (!chrome.offscreen) throw new Error('This browser does not support the offscreen worker required for stream previews.');
  if (await chrome.offscreen.hasDocument()) return;
  try {
    await chrome.offscreen.createDocument({
      url: 'pages/stream-worker-host.html',
      reasons: [chrome.offscreen.Reason.WORKERS],
      justification: 'Run the local LibAV worker used for offline stream previews and remuxing.'
    });
  } catch (error) {
    // Another service-worker event can race this call; in that case the
    // document already exists and is safe to use.
    if (!(await chrome.offscreen.hasDocument())) throw error;
  }
}

async function ensureVdownWorker() {
  if (vdownWorkerReady) return vdownWorkerReady;

  const readiness = (async () => {
    await ensureStreamWorkerHost();
    return new Promise((resolve, reject) => {
      const finish = (callback, value) => {
        clearTimeout(timer);
        vdownChannel.removeEventListener('message', ready);
        vdownReadyReject = null;
        callback(value);
      };
      const failReadiness = error => finish(reject, error);
      const timer = setTimeout(() => {
        failReadiness(new Error('LibAV worker did not start. Confirm the stream-worker files are installed.'));
      }, 10_000);
      const ready = event => {
        if (event.data?.channel === 3 && event.data?.msg?.name === 'is_ready_success') {
          finish(resolve);
        }
      };
      vdownChannel.addEventListener('message', ready);
      vdownReadyReject = failReadiness;
      try {
        // The host recreates a worker that failed while its offscreen document
        // remained alive. A handshake on every task also detects stale workers.
        vdownChannel.postMessage({ channel: 2, msg: { name: 'restart_worker', data: null } });
        vdownChannel.postMessage({ channel: 2, msg: { name: 'is_ready', data: null } });
      } catch (error) {
        failReadiness(error);
      }
    });
  })();
  vdownWorkerReady = readiness;

  try {
    await readiness;
  } catch (error) {
    if (vdownWorkerReady === readiness) vdownWorkerReady = null;
    throw error;
  } finally {
    if (vdownWorkerReady === readiness) vdownWorkerReady = null;
  }
}

async function vdownDownloadNow(args, onProgress) {
  await ensureVdownWorker();
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      const waiter = vdownWaiters.get(args.download_id);
      if (!waiter) return;
      vdownWaiters.delete(args.download_id);
      try {
        vdownChannel.postMessage({
          channel: 2,
          msg: { name: 'abort_download', data: { download_id: args.download_id } }
        });
      } catch {}
      reject(new Error('The stream worker timed out. The source may be unavailable or protected.'));
    }, 24 * 60 * 60 * 1000);
    vdownWaiters.set(args.download_id, {
      resolve: value => { clearTimeout(timeout); resolve(value); },
      reject: error => { clearTimeout(timeout); reject(error); },
      onProgress
    });
    vdownChannel.postMessage({ channel: 2, msg: { name: 'download', data: { download_args: vdownSerialize(args) } } });
  });
}

// LibAV owns a shared virtual filesystem. VDown submits operations through a
// queue; doing the same prevents a hover-preview job from corrupting or
// aborting an Instagram download that starts at the same time.
function vdownDownload(args, onProgress) {
  const task = vdownTaskChain.then(
    () => vdownDownloadNow(args, onProgress),
    () => vdownDownloadNow(args, onProgress)
  );
  vdownTaskChain = task.catch(() => {});
  return task;
}

function workerFailure(result) {
  const reason = result?.ending_reason;
  if (typeof reason === 'string') return reason;
  if (reason?.message) return reason.message;
  if (reason?.details) return reason.details;
  return 'The stream worker could not download this media. It may be protected, expired, or unavailable.';
}

// async function workerDownloadUrl(result) {
//   if (result?.aborted_no_partial) throw new Error(workerFailure(result));
//   return result?.internal_bloburl || opfsBlobUrl(result?.internal_filename);
// }

// -------------------------------------------------------
// async function workerDownloadUrl(result) {
//   if (!result || typeof result !== 'object') {
//     throw new Error('The stream worker returned no result.');
//   }

//   if (result.aborted_no_partial) {
//     throw new Error(workerFailure(result));
//   }

//   // Prefer a worker-created Blob URL when available.
//   if (typeof result.internal_bloburl === 'string' && result.internal_bloburl) {
//     return result.internal_bloburl;
//   }

//   // Otherwise use the OPFS filename returned by LibAV.
//   if (typeof result.internal_filename === 'string' && result.internal_filename) {
//     return await opfsBlobUrl(result.internal_filename);
//   }

//   // Give us the actual worker result instead of the useless
//   // "neither a file nor a download URL" message.
//   throw new Error(
//     `Worker completed without a downloadable result: ${JSON.stringify({
//       ending_reason: result.ending_reason ?? null,
//       aborted_no_partial: result.aborted_no_partial ?? false,
//       internal_filename: result.internal_filename ?? null,
//       has_internal_bloburl: Boolean(result.internal_bloburl)
//     })}`
//   );
// }



// -------------------------------------------------------
async function workerDownloadUrl(result) {
  if (!result || typeof result !== 'object') {
    throw new Error('The local stream worker returned no result.');
  }

  if (result.aborted_no_partial) {
    throw new Error(workerFailure(result));
  }

  // Check for worker-reported failures
  const reason = result?.ending_reason;
  if (reason && (
    reason.user_abort === true ||
    reason.e4XX_5XX_failure === true ||
    reason.percentage_incomplete === true ||
    reason.other_failure === true
  )) {
    // Use the specific error message from the worker if available
    const errorMessage = reason.message || reason.details || 'The stream worker reported a failure.';
    throw new Error(`Stream worker failed: ${errorMessage}`);
  }

  // PRIMARY PATH:
  // Use the OPFS file and let the durable offscreen document
  // create the Blob URL.
  if (
    typeof result.internal_filename === 'string' &&
    result.internal_filename.trim()
  ) {
    return await opfsBlobUrl(result.internal_filename);
  }

  // FALLBACK:
  // Some worker strategies may return only a Blob URL.
  if (
    typeof result.internal_bloburl === 'string' &&
    result.internal_bloburl
  ) {
    return result.internal_bloburl;
  }

  throw new Error(
    `The stream worker completed without a downloadable file. ${JSON.stringify({
      ending_reason: result.ending_reason ?? null,
      internal_filename: result.internal_filename ?? null,
      has_internal_bloburl: Boolean(result.internal_bloburl)
    })}`
  );
}
// -------------------------------------------------------



// -------------------------------------------------------

// async function opfsBlobUrl(filename) {
//   if (!filename) throw new Error('The local stream worker returned neither a file nor a download URL.');
//   await ensureVdownWorker();
//   const requestId = `opfs_${crypto.randomUUID()}`;
//   return new Promise((resolve, reject) => {
//     const timer = setTimeout(() => { opfsBlobWaiters.delete(requestId); reject(new Error('Timed out while preparing the stream file for download.')); }, 10_000);
//     opfsBlobWaiters.set(requestId, {
//       resolve: url => { clearTimeout(timer); resolve(url); },
//       reject: error => { clearTimeout(timer); reject(error); }
//     });
//     vdownChannel.postMessage({ channel: 2, msg: { name: 'create_blob_url_from_file', data: { request_id: requestId, filename } } });
//   });
// }

// -------------------------------------------------------
async function opfsBlobUrl(filename) {
  if (typeof filename !== 'string' || !filename.trim()) {
    throw new Error(
      'The stream worker finished without returning an OPFS filename.'
    );
  }

  await ensureVdownWorker();

  const requestId = `opfs_${crypto.randomUUID()}`;

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      opfsBlobWaiters.delete(requestId);
      reject(
        new Error(
          `Timed out while converting the worker file to a Blob URL: ${filename}`
        )
      );
    }, 15_000);

    opfsBlobWaiters.set(requestId, {
      resolve: url => {
        clearTimeout(timer);

        if (!url) {
          reject(new Error('The OPFS bridge returned an empty Blob URL.'));
          return;
        }

        resolve(url);
      },

      reject: error => {
        clearTimeout(timer);
        reject(
          error instanceof Error
            ? error
            : new Error(String(error))
        );
      }
    });

    vdownChannel.postMessage({
      channel: 2,
      msg: {
        name: 'create_blob_url_from_file',
        data: {
          request_id: requestId,
          filename
        }
      }
    });
  });
}
// -------------------------------------------------------

async function prepareStreamPreview(tabId, streamUrl, force = false) {
  const stream = getStreamByUrl(tabId, streamUrl);
  if (force && stream) { stream.previewFile = null; stream.previewFailed = false; }
  if (!stream || stream.previewFile || stream.previewUrl || stream.previewPending) return stream?.previewFile || stream?.previewUrl || null;
  if (['HDS', 'MSS', 'MP3', 'M4A', 'AAC', 'WAV', 'FLAC', 'OPUS'].includes(stream.type)) return null;
  const variants = stream.variants || [];
  const variant = variants.find(item => item.height === 480) || variants.find(item => item.height === 260) || variants[variants.length - 1];
  if ((stream.type === 'HLS' || stream.type === 'DASH') && !variant?.url) return null;
  if (stream.type === 'YouTube' && (!variant?.url || variant.audioOnly)) return null;
  stream.previewFailed = false;
  stream.previewPending = true;
  try {
    const id = `preview_${crypto.randomUUID()}`;
    const common = { download_id: id, headers: new Headers(stream.headers || []), good_basename: 'preview', subdir: '', save_as: false,
      muxer: 'mp4', carry_get_params: false, extension: 'mp4', is_youtube: false, throttle: false, cache: 'default' };
    let args;
    if (stream.type === 'HLS') {
      args = { ...common, will_use_jsfetch: false, strategy: 'm3u8_video_preview', url: new URL(variant.url) };
    } else if (stream.type === 'DASH') {
      args = { ...common, will_use_jsfetch: true, strategy: 'mpd_video_preview', url: safeUrlObject(stream.url), entry: variant.workerEntry, duration: 'unknown' };
    } else if (stream.type === 'YouTube') {
      const container = ['mp4', 'webm', 'mkv'].includes(variant.container) ? variant.container : 'mp4';
      args = {
        ...common,
        is_youtube: true,
        will_use_jsfetch: false,
        muxer: container,
        extension: container,
        strategy: 'youtube_video_preview',
        url: safeUrlObject(variant.url),
        ...(variant.contentLength > 0 ? { content_length: variant.contentLength } : {})
      };
    } else {
      // This is VDown's http_playlist preview route. Do not point a popup
      // <video> at a cross-origin source: create a short local OPFS preview
      // instead, which is reliable for direct MP4/WebM streams as well.
      args = { ...common, will_use_jsfetch: true, strategy: 'http_video_preview_jsfetch', url: safeUrlObject(stream.url) };
    }
    const result = await vdownDownload(args);
    // Worker Blob URLs are scoped to the worker and cannot be played by the
    // popup. VDown passes the OPFS filename and lets the UI create its own URL.
    stream.previewFile = result.internal_filename || null;
    stream.previewUrl = null;
    return stream.previewFile;
  } catch (error) {
    stream.previewFailed = true;
    console.debug('[Stream preview] unavailable:', error.message || error);
    chrome.runtime.sendMessage({ type: 'stream_preview_error', tabId, streamUrl, error: error.message || String(error) }).catch(() => {});
    return null;
  } finally {
    stream.previewPending = false;
    persistStreamStore();
    chrome.runtime.sendMessage({ type: 'streams_updated', tabId }).catch(() => {});
  }
}

// ── Offline Stream-tab downloader ───────────────────────────────────────────
// This deliberately never calls SERVER. Direct files and muxed HLS are assembled
// through the LibAV worker (vdownDownload); encrypted/adaptive A/V streams the
// worker can't handle are rejected instead of being silently sent to a server
// or producing a corrupt file.
function safeFilename(name, extension) {
  const base = String(name || 'video').replace(/[\\/:*?\"<>|]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 140) || 'video';
  return `${base}.${extension}`;
}

function notifyStreamProgress(tabId, streamUrl, progress) {
  chrome.runtime.sendMessage({ type: 'stream_download_progress', tabId, streamUrl, progress }).catch(() => {});
}

// Gets cookies for a URL and returns them as a cookie string suitable for HTTP headers
async function getCookiesForUrl(url) {
  try {
    const urlObj = new URL(url);
    const domain = urlObj.hostname;

    // Get cookies for the domain
    const cookies = await chrome.cookies.getAll({ domain });

    // Format as cookie string, filtering for path relevance
    return cookies
      .filter(cookie =>
        // Only include cookies that are relevant to this URL path
        cookie.path === '/' || urlObj.pathname.startsWith(cookie.path)
      )
      .map(cookie => `${encodeURIComponent(cookie.name)}=${encodeURIComponent(cookie.value)}`)
      .join('; ');
  } catch (error) {
    console.warn('[GrabIt] Failed to get cookies for URL:', url, error);
    return '';
  }
}
//   let extension, workerBlobUrl = null;
//   console.log('[GrabIt] OFFLINE STREAM INPUT', {
//     tabId,
//     streamUrl,
//     streamType: stream.type,
//     variantId,
//     variant,
//     streamHeaders: headers,
//     streamVariants: stream.variants,
//     hasAudioUrl: Boolean(variant?.audioUrl)
// });
//   try { if (stream.type === 'HLS') {
//     if (!variant) throw new Error('The HLS qualities are still loading. Please try again in a moment.');
//     const id = `stream_${crypto.randomUUID()}`;
//     extension = variant.container === 'webm' ? 'webm' : 'mp4';
//     updateOfflineJob(jobId, { workerDownloadId: id });
//     // VDown keeps all media bytes in its worker/OPFS. Service workers cannot
//     // create Blob URLs, so use the same route for both one- and two-source HLS.
//     const result = await vdownDownload({ download_id: id, headers: new Headers(headers), good_basename: safeFilename(stream.name, extension).replace(new RegExp(`\\.${extension}$`), ''), subdir: '', save_as: false, will_use_jsfetch: false,
//       strategy: variant.audioUrl ? 'm3u8_audio_video_two_sources' : 'm3u8_audio_video_one_source', muxer: extension, url: safeUrlObject(variant.url),
//       ...(variant.audioUrl ? { url_audio: safeUrlObject(variant.audioUrl) } : {}), carry_get_params: false,
//       extension, is_youtube: false, throttle: false, cache: 'default', duration: 'unknown' }, report);
//     workerBlobUrl = await workerDownloadUrl(result);
//   } else if (stream.type === 'DASH') {
//     if (!variant) throw new Error('The DASH qualities are still loading. Please try again in a moment.');
//     const id = `stream_${crypto.randomUUID()}`; extension = variant.container || 'mp4';
//     updateOfflineJob(jobId, { workerDownloadId: id });
//     const result = await vdownDownload({ download_id: id, headers: new Headers(headers), good_basename: safeFilename(stream.name, extension).replace(new RegExp(`\\.${extension}$`), ''), subdir: '', save_as: false, will_use_jsfetch: true,
//       strategy: 'mpd_audio_video_one_source', muxer: extension, url: safeUrlObject(stream.url), carry_get_params: false, entry: variant.workerEntry,
//       duration: 'unknown', extension, is_youtube: false, throttle: false, cache: 'default' }, report);
//     workerBlobUrl = await workerDownloadUrl(result);
//   } else {
//     const id = `stream_${crypto.randomUUID()}`;
//     extension = (stream.type === 'WebM' ? 'webm' : stream.type || 'mp4').toLowerCase();
//     updateOfflineJob(jobId, { workerDownloadId: id });
//     const result = await vdownDownload({ download_id: id, headers: new Headers(headers), good_basename: safeFilename(stream.name, extension).replace(new RegExp(`\\.${extension}$`), ''), subdir: '', save_as: false,
//       will_use_jsfetch: true,strategy: 'http_audio_video_one_source_jsfetch', url: new URL(stream.url), carry_get_params: false,
//       extension, is_youtube: false, throttle: false, cache: 'default' }, report);
//     workerBlobUrl = await workerDownloadUrl(result);
//   }
//   if (abortController.signal.aborted) throw new DOMException('Cancelled', 'AbortError');
//   if (!workerBlobUrl) throw new Error('The local stream worker did not return a downloadable file.');
//   try {
//     updateOfflineJob(jobId, { progress: { percent: 100, detail: 'Saving to Downloads/Streams…' } });
//     const id = await chrome.downloads.download({ url: workerBlobUrl, filename: `Streams/${safeFilename(stream.name, extension)}`, conflictAction: 'uniquify', saveAs: false });
//     updateOfflineJob(jobId, { browserDownloadId: id, progress: { percent: 100, detail: 'Browser download started' } });
//     notifyStreamProgress(tabId, streamUrl, { phase: 'complete', downloadId: id });
//     return { downloadId: id, jobId };
//   } finally {
//     // setTimeout(() => {
//     //   if (workerBlobUrl) vdownChannel.postMessage({ channel: 2, msg: { name: 'revoke_blob_url', data: { blob_url: workerBlobUrl } } });
//     // }, 60_000);
//     setTimeout(() => {
//     if (!workerBlobUrl) return;

//     try {
//         vdownChannel.postMessage({
//             channel: 2,
//             msg: {
//                 name: 'revoke_blob_url',
//                 data: {
//                     blob_url: workerBlobUrl
//                 }
//             }
//         });
//     } catch (error) {
//         console.warn(
//             '[GrabIt] Failed to request Blob URL cleanup:',
//             error
//         );
//     }
// }, 60_000);
//   }
//   } catch (error) {
//     updateOfflineJob(jobId, abortController.signal.aborted ? { status: 'cancelled', progress: { percent: 0, detail: 'Cancelled' } } : { status: 'failed', error: error.message || String(error) });
//     throw error;
//   } finally {
//     offlineAbortControllers.delete(jobId);
//   }
// }

async function offlineStreamDownload(tabId, streamUrl, variantId, jobId = `stream_${crypto.randomUUID()}`) {
  const stream = getStreamByUrl(tabId, streamUrl);

  if (!stream) {
    throw new Error(
      'The selected stream is no longer available. Refresh the page and try again.'
    );
  }

  const variant =
    stream.variants?.find(v => v.id === variantId) || null;

  const headers = stream.headers || [];

  const abortController = new AbortController();

  offlineAbortControllers.set(jobId, abortController);

  offlineStreamJobs.set(jobId, {
    id: jobId,
    source: 'stream',
    title: stream.name,
    url: streamUrl,
    variantId,
    tabId,
    status: 'downloading',
    createdAt: Date.now(),
    progress: {
      percent: 0,
      detail: 'Preparing stream…'
    },
    browserDownloadId: null
  });

  publishOfflineQueue();

  const report = progress => {
    const percent = progress.percent?.is_known
      ? Math.round(progress.percent.value)
      : (
          progress.total
            ? Math.round(
                ((progress.completed || 0) * 100) / progress.total
              )
            : undefined
        );
    const received =
      Number(progress.fetched_bytes_count) ||
      Number(progress.completed_bytes) ||
      0;
    const total =
      Number(progress.total_bytes_count) ||
      Number(progress.total_bytes) ||
      0;
    const elapsedSeconds = Math.max(1, (Date.now() - (offlineStreamJobs.get(jobId)?.createdAt || Date.now())) / 1000);
    const speedBps = received > 0 ? received / elapsedSeconds : 0;
    const etaSeconds = speedBps > 0 && total > received
      ? Math.ceil((total - received) / speedBps)
      : null;
    const formatBytes = bytes => bytes >= 1024 * 1024
      ? `${(bytes / 1024 / 1024).toFixed(1)} MB`
      : bytes >= 1024
        ? `${(bytes / 1024).toFixed(1)} KB`
        : `${bytes} B`;
    const formatEta = seconds => seconds >= 3600
      ? `${Math.ceil(seconds / 3600)}h`
      : seconds >= 60
        ? `${Math.ceil(seconds / 60)}m`
        : `${seconds}s`;

    if (abortController.signal.aborted) return;
    updateOfflineJob(jobId, {
      progress: {
        percent: Number.isFinite(percent) ? percent : 0,
        detail: progress.total
          ? `${progress.completed}/${progress.total} segments`
          : speedBps > 0
            ? `${formatBytes(speedBps)}/s${etaSeconds != null ? ` · ETA ${formatEta(etaSeconds)}` : ''}`
            : 'Downloading stream…',
        speed: speedBps > 0 ? `${formatBytes(speedBps)}/s` : null,
        eta: etaSeconds != null ? formatEta(etaSeconds) : null,
        receivedBytes: received,
        totalBytes: total
      }
    });

    notifyStreamProgress(tabId, streamUrl, progress);
  };

  notifyStreamProgress(tabId, streamUrl, {
    phase: 'starting'
  });

  let extension;
  let workerBlobUrl = null;

  try {
    // ============================================================
    // HLS
    // ============================================================
    if (stream.type === 'HLS') {
      if (!variant) {
        throw new Error(
          'The HLS qualities are still loading. Please try again in a moment.'
        );
      }

      const id = `stream_${crypto.randomUUID()}`;

      extension =
        variant.container === 'webm'
          ? 'webm'
          : 'mp4';

      updateOfflineJob(jobId, {
        workerDownloadId: id
      });

      const downloadArgs = {
        download_id: id,
        headers: new Headers(headers),
        good_basename: safeFilename(
          stream.name,
          extension
        ).replace(
          new RegExp(`\\.${extension}$`),
          ''
        ),
        subdir: '',
        save_as: false,
        will_use_jsfetch: false,
        strategy: variant.audioUrl
          ? 'm3u8_audio_video_two_sources'
          : 'm3u8_audio_video_one_source',
        muxer: extension,
        url: new URL(variant.url),
        ...(variant.audioUrl
          ? {
              url_audio: new URL(variant.audioUrl)
            }
          : {}),
        carry_get_params: false,
        extension,
        is_youtube: Boolean(stream.isYoutube),
        throttle: false,
        cache: 'default',
        duration: 'unknown'
      };

      const result =
        await vdownDownload(
          downloadArgs,
          report
        );

      workerBlobUrl =
        await workerDownloadUrl(result);

    // ============================================================
    // DASH
    // ============================================================
    } else if (stream.type === 'DASH') {
      if (!variant) {
        throw new Error(
          'The DASH qualities are still loading. Please try again in a moment.'
        );
      }

      const id =
        `stream_${crypto.randomUUID()}`;

      extension =
        variant.container || 'mp4';

      updateOfflineJob(jobId, {
        workerDownloadId: id
      });

      const downloadArgs = {
        download_id: id,
        headers: new Headers(headers),
        good_basename: safeFilename(
          stream.name,
          extension
        ).replace(
          new RegExp(`\\.${extension}$`),
          ''
        ),
        subdir: '',
        save_as: false,
        will_use_jsfetch: true,
        strategy: 'mpd_audio_video_one_source',
        muxer: extension,
        url: new URL(stream.url),
        carry_get_params: false,
        entry: variant.workerEntry,
        duration: 'unknown',
        extension,
        is_youtube: Boolean(stream.isYoutube),
        throttle: false,
        cache: 'default'
      };

      const result =
        await vdownDownload(
          downloadArgs,
          report
        );

      workerBlobUrl =
        await workerDownloadUrl(result);

    // ============================================================
    // YOUTUBE
    // ============================================================
    } else if (stream.type === 'YouTube') {
      if (!variant?.url) {
        throw new Error('The selected YouTube format is no longer available. Refresh the page and try again.');
      }

      extension = variant.audioOnly
        ? 'mp3'
        : (['mp4', 'webm', 'mkv'].includes(variant.container) ? variant.container : 'mp4');
      const id = `stream_${crypto.randomUUID()}`;
      updateOfflineJob(jobId, { workerDownloadId: id });
      const downloadArgs = {
        download_id: id,
        headers: new Headers(headers),
        good_basename: safeFilename(stream.name, extension).replace(new RegExp(`\\.${extension}$`), ''),
        subdir: '',
        save_as: false,
        will_use_jsfetch: false,
        strategy: variant.audioOnly
          ? 'youtube_audio_only'
          : variant.audioUrl
            ? 'youtube_audio_video_two_sources'
            : 'youtube_audio_video_one_source',
        muxer: extension,
        url: safeUrlObject(variant.url),
        ...(variant.audioUrl ? { url_audio: safeUrlObject(variant.audioUrl) } : {}),
        ...(variant.contentLength > 0 ? { content_length: variant.contentLength } : {}),
        ...(variant.audioContentLength > 0 ? { audio_content_length: variant.audioContentLength } : {}),
        carry_get_params: false,
        extension,
        is_youtube: true,
        throttle: false,
        cache: 'default',
        duration: stream.duration || 'unknown'
      };
      const result = await vdownDownload(downloadArgs, report);
      workerBlobUrl = await workerDownloadUrl(result);

    // ============================================================
    // DIRECT HTTP / MP4 / WEBM / ETC.
    // ============================================================
    } else {
      const id =
        `stream_${crypto.randomUUID()}`;

      extension =
        (
          stream.type === 'WebM'
            ? 'webm'
            : stream.type || 'mp4'
        ).toLowerCase();

      updateOfflineJob(jobId, {
        workerDownloadId: id
      });

      const downloadArgs = {
        download_id: id,
        headers: new Headers(headers),
        good_basename: safeFilename(
          stream.name,
          extension
        ).replace(
          new RegExp(`\\.${extension}$`),
          ''
        ),
        subdir: '',
        save_as: false,

        // Use VDown's JS-fetch route.
        will_use_jsfetch: true,
        strategy:
          'http_audio_video_one_source_jsfetch',

        url: new URL(stream.url),
        // LibAV selects the output container from this value. Without it the
        // worker writes to a `.undefined` output name, which can produce a
        // completed browser download that media players cannot decode.
        muxer: extension,
        carry_get_params: false,
        extension,
        is_youtube: Boolean(stream.isYoutube),
        throttle: false,
        cache: 'default'
      };

      const result =
        await vdownDownload(
          downloadArgs,
          report
        );

      workerBlobUrl =
        await workerDownloadUrl(result);
    }

    // ============================================================
    // CHECK RESULT
    // ============================================================
    if (abortController.signal.aborted) {
      throw new DOMException(
        'Cancelled',
        'AbortError'
      );
    }

    if (!workerBlobUrl) {
      throw new Error(
        'The local stream worker did not return a downloadable file.'
      );
    }

    // ============================================================
    // START CHROME DOWNLOAD
    // ============================================================
    try {
      updateOfflineJob(jobId, {
        progress: {
          percent: 100,
          detail:
            'Saving to Downloads/Streams…'
        }
      });

      const browserDownloadId =
        await chrome.downloads.download({
          url: workerBlobUrl,
          filename:
            `Streams/${safeFilename(
              stream.name,
              extension
            )}`,
          conflictAction: 'uniquify',
          saveAs: false
        });

      updateOfflineJob(jobId, {
        browserDownloadId,
        blobUrl: workerBlobUrl,
        progress: {
          percent: 100,
          detail:
            'Browser download started'
        }
      });
      // Covers the small race where a fast browser download completes before
      // the onChanged listener sees the newly assigned download id.
      void syncOfflineBrowserDownload(jobId);

      notifyStreamProgress(
        tabId,
        streamUrl,
        {
          phase: 'complete',
          downloadId: browserDownloadId
        }
      );

      return {
        downloadId: browserDownloadId,
        jobId
      };

    } catch (error) {
      // No browser download owns this URL if starting it failed.
      revokeWorkerBlobUrl(workerBlobUrl);
      throw error;
    }

  } catch (error) {
    updateOfflineJob(
      jobId,
      abortController.signal.aborted
        ? {
            status: 'cancelled',
            progress: {
              percent: 0,
              detail: 'Cancelled'
            }
          }
        : {
            status: 'failed',
            error:
              error?.message ||
              String(error)
          }
    );

    throw error;

  } finally {
    offlineAbortControllers.delete(jobId);
  }
}

function startOfflineStreamDownload(tabId, streamUrl, variantId) {
  const duplicate = [...offlineStreamJobs.values()].find(job =>
    job.source === 'stream'
    && job.status === 'downloading'
    && job.url === streamUrl
    && (job.variantId || '') === (variantId || '')
  );
  if (duplicate) return duplicate.id;

  const jobId = `stream_${crypto.randomUUID()}`;
  // Intentionally do not await this work from the popup message handler. The
  // worker can remux a long stream for minutes; the queue is the authoritative
  // source for progress and its eventual success or failure.
  void offlineStreamDownload(tabId, streamUrl, variantId, jobId).catch(error => {
    console.error('[GrabIt] Background stream download failed:', error);
  });
  return jobId;
}

async function enqueueServerStreamDownload(stream) {
  let response;
  try {
    response = await serverFetch('http://127.0.0.1:7272/download/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: stream.url,
        action: 'download_stream',
        platform: 'generic',
        title: stream.name || stream.url,
        options: { streamType: stream.type, name: stream.name }
      })
    });
  } catch (error) {
    throw new Error(`Start the local GrabIt download server to download this stream: ${error.message}`);
  }
  const result = await response.json();
  if (!response.ok || !result.id) {
    throw new Error(result.error || `Local download server returned HTTP ${response.status}`);
  }
  return result.id;
}


// ── Message router ────────────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {

  if (msg?.type === 'GRABIT_START_SERVER') {
    if (sender.tab || sender.url !== chrome.runtime.getURL('pages/popup.html')) {
      sendResponse({ ok: false, error: 'Only GrabIt extension pages can start the local server.' });
      return false;
    }
    startNativeServer().then(token => {
      connectDownloadNotifications(token);
      sendResponse({ ok: true, token });
    }, error => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  // VDown-compatible dedicated detectors (Vimeo, VK, Bilibili, etc.).
  // Their parsed manifests contain the real rendition list, including URLs that
  // may never appear as a browser network request.
  if (msg?.channel === 0 && msg?.msg?.name === 'on_media') {
    const tabId = sender.tab?.id;
    if (tabId != null) {
      try { addDetectorMedia(tabId, msg.msg.data?.media, sender.tab?.title || '', sender.tab?.url || ''); }
      catch (error) { console.debug('[VDown detector] ignored malformed media:', error.message || error); }
      sendResponse({ ok: true });
    }
    return true;
  }

  if (msg?.channel === 0 && msg?.msg?.name === 'qjs') {
    void evaluateVdownQjs(msg.msg.data, sender)
      .catch(error => console.error('[YouTube detector] QuickJS bridge failed:', error))
      .finally(() => sendResponse({ ok: true }));
    return true;
  }

  // Popup asking for all detected streams on the active tab
  if (msg.type === 'GET_STREAMS') {
    chrome.tabs.query({ active: true, currentWindow: true }, async (tabs) => {
      await streamStoreReady;
      const tabId = tabs[0]?.id;
      if (tabId) await scanDomOfTab(tabId); // run DOM scan on every popup open
      const streams = tabId ? [...(tabStreams.get(tabId)?.values() || [])] : [];
      // Prefer parsed detector media, then verified adaptive media, then
      // direct heuristics; within each group prefer the best usable quality.
      streams.sort((a, b) => {
        const left = streamRank(a), right = streamRank(b);
        return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
      });
      sendResponse({ streams, tabId });
    });
    return true;
  }

  if (msg.type === 'CLEAR_STREAMS') {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tabId = tabs[0]?.id;
      if (tabId) { tabStreams.delete(tabId); updateBadge(tabId, 0); persistStreamStore(); }
      sendResponse({ ok: true });
    });
    return true;
  }

  if (msg.type === 'GET_OFFLINE_STREAM_QUEUE') {
    offlineQueueReady.then(() => sendResponse({ queue: [...offlineStreamJobs.values()] }));
    return true;
  }

  if (msg.type === 'OFFLINE_STREAM_QUEUE_ACTION') {
    const job = offlineStreamJobs.get(msg.id);
    (async () => {
      try {
        if (msg.action === 'cancel' && job) {
          updateOfflineJob(job.id, { cancelRequested: true, progress: { percent: 0, detail: 'Cancelling…' } });
          offlineAbortControllers.get(job.id)?.abort();
          if (job.workerDownloadId) vdownChannel.postMessage({ channel: 2, msg: { name: 'abort_download', data: { download_id: job.workerDownloadId } } });
          if (job.browserDownloadId != null) await chrome.downloads.cancel(job.browserDownloadId);
          else updateOfflineJob(job.id, { status: 'cancelled', progress: { percent: 0, detail: 'Cancelled' } });
        }
        if (msg.action === 'retry' && job) {
          if (!['failed', 'cancelled'].includes(job.status)) throw new Error('Only failed or cancelled stream downloads can be retried.');
          const retryJobId = startOfflineStreamDownload(job.tabId, job.url, job.variantId || '');
          sendResponse({ ok: true, jobId: retryJobId });
          return;
        }
        if (msg.action === 'remove' && job) { offlineStreamJobs.delete(job.id); publishOfflineQueue(); }
        if (msg.action === 'clear-completed') {
          for (const [id, item] of offlineStreamJobs) {
            if (['complete', 'failed', 'cancelled'].includes(item.status)) offlineStreamJobs.delete(id);
          }
          publishOfflineQueue();
        }
        sendResponse({ ok: true });
      } catch (error) { sendResponse({ ok: false, error: error.message || String(error) }); }
    })();
    return true;
  }

  if (msg.type === 'DOWNLOAD_STREAM_OFFLINE') {
    chrome.tabs.query({ active: true, currentWindow: true }, async (tabs) => {
      try {
        await streamStoreReady;
        const tabId = tabs[0]?.id;
        const stream = getStreamByUrl(tabId, msg.streamUrl);
        if (!stream) {
          throw new Error('The selected stream is no longer available. Refresh the page and try again.');
        }
        if (stream.type === 'HDS' || stream.type === 'MSS') {
          const serverQueueId = await enqueueServerStreamDownload(stream);
          sendResponse({ ok: true, serverQueueId });
          return;
        }
        const jobId = startOfflineStreamDownload(tabId, msg.streamUrl, msg.variantId);
        sendResponse({ ok: true, jobId });
      } catch (error) { sendResponse({ ok: false, error: error.message || String(error) }); }
    });
    return true;
  }

  if (msg.type === 'REQUEST_STREAM_PREVIEW') {
    chrome.tabs.query({ active: true, currentWindow: true }, async (tabs) => {
      try { sendResponse({ ok: true, previewFile: await prepareStreamPreview(tabs[0]?.id, msg.streamUrl, Boolean(msg.force)) }); }
      catch (error) { sendResponse({ ok: false, error: error.message || String(error) }); }
    });
    return true;
  }

  // From content.js DOM scanner
  if (msg.type === 'STREAM_DETECTED') {
    addStream(sender.tab?.id, msg.url, msg.pageTitle || '');
    sendResponse({ ok: true });
    return true;
  }


  if (msg.type === 'GET_TAB_ID') {
    sendResponse({ tabId: sender.tab?.id });
    return true;
  }
});

// ── Startup ───────────────────────────────────────────────────────────────────
console.log('[GrabIt] Background service worker active — stream detection enabled');

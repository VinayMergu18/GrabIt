/**
 * playlist-worker.js — Progressive playlist size enrichment.
 *
 * Takes the flat entry list from `--flat-playlist` (which has no format/size
 * info) and probes each video concurrently in a pool of up to MAX_WORKERS
 * yt-dlp processes. As each video resolves we:
 *   1. Accumulate bytes per quality tier (144p → 2160p) and per audio format.
 *   2. Broadcast a `playlist_progress` WS event so the UI can show live totals.
 *   3. Cache each video's metadata for later single-video probes.
 *
 * The first workers are spread across the playlist for representative early
 * progress. Every entry is then probed; totals remain partial until completion.
 * Callers can abort in-flight processes when the user changes size mode.
 */

'use strict';

const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);

const { getCookiesArgs }              = require('./cookies');
const { videoCache, formatCache }     = require('./cache');
const { broadcastPlaylistProgress }   = require('./websocket');
const { buildFullFormatsFromMeta }    = require('./detector');

const MAX_WORKERS  = 5;
const EXEC_TIMEOUT = 25000;
const EXEC_BUFFER  = 20 * 1024 * 1024;

function getYtDlpBin() { return process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp'; }

/**
 * Quality tier heights we aggregate sizes for.
 * Must match the TIERS array in detector.js buildVideoFormats().
 */
const TIER_HEIGHTS = [144, 240, 360, 480, 720, 1080, 1440, 2160];
const AUDIO_FMTS   = ['mp3', 'm4a', 'aac', 'opus', 'flac', 'wav', 'ogg'];

/**
 * @param {string}   playlistId  Playlist/list ID (for WS events)
 * @param {string}   tabId       Extension tab ID (for WS routing)
 * @param {object[]} entries     Flat entry objects from yt-dlp --flat-playlist
 * @param {string}   cookieFile  Path to cookies file (may be null)
 * @returns {{ cancel: () => void }} control handle
 */

function startPlaylistEnrichment(playlistId, tabId, entries, cookieFile, scanId, onProgress) {
  let cancelled = false;
  const activeControllers = new Set();
  const cancel = () => {
    cancelled = true;
    for (const controller of activeControllers) controller.abort();
  };

  const probeEntries = _prioritizeSpread(entries);
  const total = entries.length;
  const videoTotals = Object.fromEntries(TIER_HEIGHTS.map(h => [h, 0]));
  const subtitleTotals = Object.fromEntries(TIER_HEIGHTS.map(h => [h, 0]));
  const audioTotals = Object.fromEntries(AUDIO_FMTS.map(f => [f, 0]));
  const videoSizeIsEstimate = Object.fromEntries(TIER_HEIGHTS.map(h => [h, false]));
  const subtitleSizeIsEstimate = Object.fromEntries(TIER_HEIGHTS.map(h => [h, true]));
  const audioSizeIsEstimate = Object.fromEntries(AUDIO_FMTS.map(f => [f, false]));
  const totalDuration = { value: 0 };
  const subtitleLanguages = new Map();

  let completed = 0;
  let skipped   = 0;
  let missingSizeCount = 0;

  const reportProgress = done => {
    const progress = {
      scanId,
      completed,
      total,
      skipped,
      partial: skipped > 0 || missingSizeCount > 0,
      missingSizeCount,
      videoTotals: { ...videoTotals },
      subtitleTotals: { ...subtitleTotals },
      audioTotals: { ...audioTotals },
      videoSizeIsEstimate: { ...videoSizeIsEstimate },
      subtitleSizeIsEstimate: { ...subtitleSizeIsEstimate },
      audioSizeIsEstimate: { ...audioSizeIsEstimate },
      subtitleInfo: {
        hasSubtitles: subtitleLanguages.size > 0,
        languages: Array.from(subtitleLanguages.values()),
        subOverheadBytes: subtitleTotals[144]
      },
      totalDuration: totalDuration.value,
      done
    };
    _broadcast(playlistId, tabId, progress);
    onProgress?.(progress);
  };

  reportProgress(false);

  _runPool(probeEntries, MAX_WORKERS, async (entry) => {
    if (cancelled) return;

    const videoId = entry.id;
    const url     = entry.webpage_url || `https://www.youtube.com/watch?v=${videoId}`;

    try {
      let formats = formatCache.get(videoId);
      let duration = entry.duration || 0;

      if (!formats) {
        const controller = new AbortController();
        activeControllers.add(controller);
        let meta;
        try {
          meta = await _probeVideo(url, cookieFile, controller.signal);
        } finally {
          activeControllers.delete(controller);
        }
        if (cancelled) return;
        if (!meta) {
          skipped++;
          reportProgress(false);
          return;
        }

        videoCache.set(videoId, meta);
        formats = buildFullFormatsFromMeta(meta);
        formatCache.set(videoId, formats);
        duration = meta.duration || duration;
      } else {
        duration = videoCache.get(videoId)?.duration || duration;
      }
      totalDuration.value += duration;

      const subInfo = formats.subtitleInfo;
      if (subInfo?.languages?.length) {
        for (const lang of subInfo.languages) {
          const existing = subtitleLanguages.get(lang.code);
          if (!existing || (lang.isManual && !existing.isManual)) {
            subtitleLanguages.set(lang.code, { ...lang });
          }
        }
      }

      const videoFormats = formats.videoFormats || [];
      const videoSubFormats = formats.videoSubFormats || [];

      for (const tier of TIER_HEIGHTS) {
        const videoBest = videoFormats
          .filter(f => f.available && f.size && f.height <= tier)
          .sort((a, b) => b.height - a.height)[0];
        const subBest = videoSubFormats
          .filter(f => f.available && f.size && f.height <= tier)
          .sort((a, b) => b.height - a.height)[0];

        if (videoBest && subBest) {
          subtitleTotals[tier] += Math.max(0, subBest.size - videoBest.size);
        }

        const best = videoFormats
          .filter(f => f.available && f.size && f.height <= tier)
          .sort((a, b) => b.height - a.height)[0];
        if (best) {
          videoTotals[tier] += best.size;
          videoSizeIsEstimate[tier] ||= Boolean(best.sizeIsEstimate);
        } else {
          videoSizeIsEstimate[tier] = true;
          missingSizeCount++;
        }
      }

      for (const fmt of AUDIO_FMTS) {
        const match = formats.audioFormats.find(f => f.fmt === fmt);
        if (match?.size) {
          audioTotals[fmt] += match.size;
          audioSizeIsEstimate[fmt] ||= Boolean(match.sizeIsEstimate);
        } else {
          audioSizeIsEstimate[fmt] = true;
          missingSizeCount++;
        }
      }
      completed++;
    } catch (error) {
      if (cancelled) return;
      skipped++;
      console.warn(`[PlaylistProbe] Failed to size ${videoId}:`, error.message);
    }

    if (cancelled) return;
    reportProgress(false);
  }).then(() => {
    if (cancelled) return;
    reportProgress(true);
  });

  return { cancel };
}

function _prioritizeSpread(entries) {
  const sampleCount = Math.min(20, entries.length);
  if (sampleCount < 2) return entries.slice();
  const sampleIndexes = new Set(
    Array.from({ length: sampleCount }, (_, index) =>
      Math.floor(index * (entries.length - 1) / (sampleCount - 1))
    )
  );
  return [
    ...Array.from(sampleIndexes, index => entries[index]),
    ...entries.filter((_, index) => !sampleIndexes.has(index))
  ];
}

function _broadcast(playlistId, tabId, data) {
  broadcastPlaylistProgress(playlistId, tabId, data);
}

async function _probeVideo(url, cookieFile, signal) {
  const ytdlp = getYtDlpBin();
  const cookies = cookieFile ? ['--cookies', cookieFile] : [];
  const args = [
    '--dump-json', '--no-playlist', '--no-check-formats',
    '--quiet', '--no-warnings',
    ...cookies,
    url
  ];
  let stdout;
  try {
    ({ stdout } = await execFileAsync(ytdlp, args, {
      timeout: EXEC_TIMEOUT,
      maxBuffer: EXEC_BUFFER,
      signal
    }));
  } catch (e) {
    if (e.stdout?.trim()) { stdout = e.stdout; }
    else return null; // unavailable — skip silently
  }

  for (const line of (stdout || '').trim().split('\n').filter(Boolean)) {
    try {
      const obj = JSON.parse(line);
      if (obj?.id) return obj;
    } catch {}
  }
  console.log("[Probe] No JSON:", url);
  return null;
}

/** Generic async worker pool. */
async function _runPool(items, concurrency, worker) {
  let i = 0;
  async function next() {
    while (i < items.length) {
      const item = items[i++];
      await worker(item);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, next));
}

module.exports = { startPlaylistEnrichment };

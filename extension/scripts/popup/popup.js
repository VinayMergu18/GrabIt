/**
 * popup.js — GrabIt popup logic.
 *
 * - Probes current tab on open (Stage 1 instantly, Stage 2 async)
 * - Routes to correct panel based on platform
 * - Real-time queue updates via WebSocket
 * - Settings management
 */


// ── State ─────────────────────────────────────────────────────────────────────
const state = {
  serverOnline: false,
  serverToken: null,
  activeTab: 'youtube',
  activeSettingsTab: 'youtube',
  currentTabId: null,
  currentUrl: '',
  ytProbe: null,
  igProbe: null,
  genProbe: null,
  queue: [],
  history: [],
  settings: {},
  downloadIds: {}, // url -> download id
  ws: null,
  wsRetry: null,
  selectedQuality: 'best',
  selectedAudioFmt: 'mp3',
  offlineQueue: [],
  serverQueue: [],
  igSelectedSlide: null // override for "Download Selected Slide"
};
let ytProbeRequestId = 0;
let genericProbeRequestId = 0;
let sizeModeUpdating = false;

// A Blob URL belongs to the popup document. Keep VDown's worker output in
// OPFS and create these URLs here, rather than trying to play a worker-scoped
// Blob URL (which is why the previous cards stayed black).
const previewObjectUrls = new Set();
window.addEventListener('unload', () => {
  for (const url of previewObjectUrls) URL.revokeObjectURL(url);
  previewObjectUrls.clear();
});

// ── Server ─────────────────────────────────────────────────────────────────────
const SERVER = 'http://127.0.0.1:7272';
const WS_URL = 'ws://127.0.0.1:7272';

async function api(method, path, body) {
  const verb = method.toUpperCase();
  if (!state.serverToken || (verb !== 'GET' && !state.serverOnline)) {
    state.serverToken = await startLocalServer();
  }
  const opts = { method, headers: { 'Content-Type': 'application/json' } };
  opts.headers.Authorization = `Bearer ${state.serverToken}`;
  if (body) opts.body = JSON.stringify(body);
  let r;
  try {
    r = await fetch(`${SERVER}${path}`, opts);
  } catch (error) {
    if (verb === 'GET') throw error;
    state.serverToken = await startLocalServer();
    opts.headers.Authorization = `Bearer ${state.serverToken}`;
    r = await fetch(`${SERVER}${path}`, opts);
  }
  if (!r.ok) throw new Error(await r.text());
  return r.json();
}

function startLocalServer() {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ type: 'GRABIT_START_SERVER' }, response => {
      if (chrome.runtime.lastError) {
        reject(new Error(`GrabIt native host is unavailable: ${chrome.runtime.lastError.message}`));
        return;
      }
      if (!response?.ok || !response.token) {
        reject(new Error(response?.error || 'GrabIt server could not be started.'));
        return;
      }
      state.serverToken = response.token;
      setServerStatus(true);
      connectWS();
      resolve(response.token);
    });
  });
}

function toast(msg, type = '') {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.className = 'show' + (type ? ` ${type}` : '');
  clearTimeout(el._timer);
  el._timer = setTimeout(() => { el.className = ''; }, 2800);
}

function icon(name, size = 14) {
  const icons = {
    download: `<svg width="${size}" height="${size}" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"/></svg>`,
    video: `<svg width="${size}" height="${size}" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M15 10l4.553-2.276A1 1 0 0121 8.723v6.554a1 1 0 01-1.447.894L15 14M3 8a2 2 0 012-2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V8z"/></svg>`,
    audio: `<svg width="${size}" height="${size}" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M9 19V6l12-3v13M9 19c0 1.105-1.343 2-3 2s-3-.895-3-2 1.343-2 3-2 3 .895 3 2z"/></svg>`,
    photo: `<svg width="${size}" height="${size}" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z"/></svg>`,
    playlist: `<svg width="${size}" height="${size}" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M4 6h16M4 10h16M4 14h10M4 18h10"/></svg>`,
    folder: `<svg width="${size}" height="${size}" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v9a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2V7z"/></svg>`,
    file: `<svg width="${size}" height="${size}" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"/></svg>`,
    retry: `<svg width="${size}" height="${size}" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"/></svg>`,
    x: `<svg width="${size}" height="${size}" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12"/></svg>`,
    check: `<svg width="${size}" height="${size}" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M5 13l4 4L19 7"/></svg>`,
    subs: `<svg width="${size}" height="${size}" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M7 8h10M7 12h4m1 8l-4-4H5a2 2 0 01-2-2V6a2 2 0 012-2h14a2 2 0 012 2v8a2 2 0 01-2 2v8a2 2 0 01-2 2h-3l-4 4z"/></svg>`,
    slides: `<svg width="${size}" height="${size}" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M4 5a1 1 0 011-1h14a1 1 0 011 1v2a1 1 0 01-1 1H5a1 1 0 01-1-1V5zM4 13a1 1 0 011-1h6a1 1 0 011 1v6a1 1 0 01-1 1H5a1 1 0 01-1-1v-6zM16 13a1 1 0 011-1h2a1 1 0 011 1v6a1 1 0 01-1 1h-2a1 1 0 01-1 1v-6z"/></svg>`,
    history: `<svg width="${size}" height="${size}" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z"/></svg>`,
    link: `<svg width="${size}" height="${size}" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101"/><path stroke-linecap="round" stroke-linejoin="round" d="M10.172 13.828a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.101 1.102"/></svg>`
  };
  return icons[name] || '';
}

function fmtSize(bytes) {
  if (!bytes) return '';
  if (bytes < 1024) return bytes + 'B';
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + 'KB';
  if (bytes < 1073741824) return (bytes / 1048576).toFixed(1) + 'MB';
  return (bytes / 1073741824).toFixed(2) + 'GB';
}

const SIZE_MODE_ORDER = ['Q', 'A', 'N'];
const SIZE_MODE_NAMES = {
  Q: 'Query sizes',
  A: 'Average estimates',
  N: 'No pre-download sizes'
};

function getSizeMode() {
  const mode = state.settings?.app?.sizeMode;
  return SIZE_MODE_ORDER.includes(mode) ? mode : 'Q';
}

function renderSizeModeControl() {
  const mode = getSizeMode();
  const nextMode = SIZE_MODE_ORDER[(SIZE_MODE_ORDER.indexOf(mode) + 1) % SIZE_MODE_ORDER.length];
  return `<div class="size-mode-control">
    <span>Size mode</span>
    <button type="button" class="size-mode-button" id="size-mode-toggle"
      aria-label="${SIZE_MODE_NAMES[mode]}. Click to switch to ${SIZE_MODE_NAMES[nextMode]}."
      title="${SIZE_MODE_NAMES[mode]} — click for ${SIZE_MODE_NAMES[nextMode]}">${mode}</button>
  </div>`;
}

function sizeText(bytes, estimated = false, partial = false) {
  if (getSizeMode() === 'N' || !Number.isFinite(Number(bytes)) || Number(bytes) <= 0) return '—';
  return `${estimated || partial || getSizeMode() === 'A' ? '~' : ''}${fmtSize(Number(bytes)) || '—'}`;
}

async function cycleSizeMode() {
  if (sizeModeUpdating) return;
  sizeModeUpdating = true;
  try {
    const previousMode = getSizeMode();
    const nextMode = SIZE_MODE_ORDER[(SIZE_MODE_ORDER.indexOf(previousMode) + 1) % SIZE_MODE_ORDER.length];
    const scanId = state.ytProbe?.scanId;

    try {
      state.settings = await api('PATCH', '/settings/app', { sizeMode: nextMode });
    } catch (error) {
      toast(`Could not save size mode: ${error.message}`, 'error');
      return;
    }

    if (previousMode === 'Q' && nextMode !== 'Q' && scanId && state.ytProbe?.enriching) {
      try {
        await api('POST', `/probe/cancel/${encodeURIComponent(scanId)}`);
      } catch (error) {
        toast(`Could not stop playlist size scan: ${error.message}`, 'error');
      }
    }

    if (state.activeTab === 'youtube' && state.currentUrl) {
      probeYT(state.currentUrl);
    } else if (state.activeTab === 'generic' && state.currentUrl) {
      probeGeneric(state.currentUrl);
    }
  } finally {
    sizeModeUpdating = false;
  }
}

function wireSizeModeControl() {
  document.getElementById('size-mode-toggle')?.addEventListener('click', cycleSizeMode);
}

function fmtDuration(secs) {
  if (!secs) return '';
  const h = Math.floor(secs / 3600), m = Math.floor((secs % 3600) / 60), s = Math.floor(secs % 60);
  return h ? `${h}:${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}` : `${m}:${String(s).padStart(2,'0')}`;
}

function fmtDate(ts) {
  if (!ts) return '';
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function timeAgo(ts) {
  const diff = Date.now() - ts;
  if (diff < 60000) return 'just now';
  if (diff < 3600000) return Math.floor(diff/60000) + 'm ago';
  if (diff < 86400000) return Math.floor(diff/3600000) + 'h ago';
  return Math.floor(diff/86400000) + 'd ago';
}

// Playlist progress persistence
function savePlaylistProgress(tabId, playlistId, progress) {
  const key = `playlistProgress-${tabId}-${playlistId}`;
  chrome.storage.local.set({ [key]: progress });
}

function loadPlaylistProgress(tabId, playlistId) {
  const key = `playlistProgress-${tabId}-${playlistId}`;
  return new Promise((resolve) => {
    chrome.storage.local.get([key], (result) => {
      resolve(result[key] || null);
    });
  });
}
async function getCookiesForUrl(url) {
  try {
    const urlObj = new URL(url);
    const domain = urlObj.hostname.startsWith('www.') ? urlObj.hostname.slice(4) : urlObj.hostname;
    const cookies = await chrome.cookies.getAll({ domain });
    if (cookies.length === 0) return '';
    const lines = [
      '# Netscape HTTP Cookie File',
      '# Generated by GrabIt',
      '',
      ...cookies.map(c => {
        const domainFlag = c.domain.startsWith('.') ? c.domain : '.' + c.domain;
        const path = c.path || '/';
        const secure = c.secure ? 'TRUE' : 'FALSE';
        const expires = c.expirationDate ? Math.floor(c.expirationDate) : '0';
        const name = c.name.replace(/\t/g, ' ');
        const value = c.value.replace(/\t/g, ' ');
        return [domainFlag, 'TRUE', path, secure, expires, name, value].join('\t');
      }),
      ''
    ];
    return lines.join('\n');
  } catch (e) {
    console.error('Failed to get cookies:', e);
    return '';
  }
}
async function getYouTubeCookieStoreId() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return undefined;
  // Firefox
  if (tab.cookieStoreId) return tab.cookieStoreId;
  // Chrome: get cookie stores and find matching tabId
  const stores = await chrome.cookies.getAllCookieStores();
  return stores.find(s => s.tabIds.includes(tab.id))?.id;
}

// Get cookies for youtube.com and format as Netscape cookie file string
async function getYouTubeCookies() {
  try {
    const storeId = await getYouTubeCookieStoreId();
    const details = { url: 'https://www.youtube.com' };
    if (storeId) {
      details.storeId = storeId;
    }
    const cookies = await chrome.cookies.getAll(details);
    if (!cookies || cookies.length === 0) return '';
    // Build Netscape format lines
    const lines = [
      '# Netscape HTTP Cookie File',
      '# https://curl.haxx.se/rfc/cookie_spec.html',
      '# This is a generated file! Do not edit.',
      ''
    ];
    for (const c of cookies) {
      const domain = c.domain.startsWith('.') ? c.domain : '.' + c.domain;
      const includeSubDomain = domain.startsWith('.') ? 'TRUE' : 'FALSE';
      const path = c.path || '/';
      const secure = c.secure ? 'TRUE' : 'FALSE';
      const expires = c.expirationDate ? Math.floor(c.expirationDate) : '0';
      // Ensure no tab characters in name/value (replace with space)
      const name = c.name.replace(/\t/g, ' ');
      const value = c.value.replace(/\t/g, ' ');
      const line = [domain, includeSubDomain, path, secure, expires, name, value].join('\t');
      lines.push(line);
    }
    lines.push(''); // trailing newline
    return lines.join('\n');
  } catch (err) {
    console.error('Failed to get YouTube cookies:', err);
    return '';
  }
}

// Get cookies for instagram.com and format as Netscape cookie file string
async function getInstagramCookies() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab) return '';

    let details = { url: 'https://www.instagram.com' };

    // Firefox
    if (tab.cookieStoreId) {
      details.storeId = tab.cookieStoreId;
    } else {
      // Chrome: get cookie stores and find matching tabId
      const stores = await chrome.cookies.getAllCookieStores();
      const store = stores.find(s => s.tabIds.includes(tab.id));
      if (store) {
        details.storeId = store.id;
      }
    }

    const cookies = await chrome.cookies.getAll(details);
    if (!cookies || cookies.length === 0) return '';

    // Build Netscape format lines
    const lines = [
      '# Netscape HTTP Cookie File',
      '# https://curl.haxx.se/rfc/cookie_spec.html',
      '# This is a generated file! Do not edit.',
      ''
    ];
    for (const c of cookies) {
      const domain = c.domain.startsWith('.') ? c.domain : '.' + c.domain;
      const includeSubDomain = domain.startsWith('.') ? 'TRUE' : 'FALSE';
      const path = c.path || '/';
      const secure = c.secure ? 'TRUE' : 'FALSE';
      const expires = c.expirationDate ? Math.floor(c.expirationDate) : '0';
      // Ensure no tab characters in name/value (replace with space)
      const name = c.name.replace(/\t/g, ' ');
      const value = c.value.replace(/\t/g, ' ');
      const line = [domain, includeSubDomain, path, secure, expires, name, value].join('\t');
      lines.push(line);
    }
    lines.push(''); // trailing newline
    return lines.join('\n');
  } catch (err) {
    console.error('Failed to get Instagram cookies:', err);
    return '';
  }
}

// Get cookies for current tab and format as Netscape cookie file string
async function getCurrentTabCookies() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab) return '';

    let details = { url: tab.url };

    // Firefox
    if (tab.cookieStoreId) {
      details.storeId = tab.cookieStoreId;
    } else {
      // Chrome: get cookie stores and find matching tabId
      const stores = await chrome.cookies.getAllCookieStores();
      const store = stores.find(s => s.tabIds.includes(tab.id));
      if (store) {
        details.storeId = store.id;
      }
    }

    const cookies = await chrome.cookies.getAll(details);
    if (!cookies || cookies.length === 0) return '';

    // Build Netscape format lines
    const lines = [
      '# Netscape HTTP Cookie File',
      '# https://curl.haxx.se/rfc/cookie_spec.html',
      '# This is a generated file! Do not edit.',
      ''
    ];
    for (const c of cookies) {
      const domain = c.domain.startsWith('.') ? c.domain : '.' + c.domain;
      const includeSubDomain = domain.startsWith('.') ? 'TRUE' : 'FALSE';
      const path = c.path || '/';
      const secure = c.secure ? 'TRUE' : 'FALSE';
      const expires = c.expirationDate ? Math.floor(c.expirationDate) : '0';
      // Ensure no tab characters in name/value (replace with space)
      const name = c.name.replace(/\t/g, ' ');
      const value = c.value.replace(/\t/g, ' ');
      const line = [domain, includeSubDomain, path, secure, expires, name, value].join('\t');
      lines.push(line);
    }
    lines.push(''); // trailing newline
    return lines.join('\n');
  } catch (err) {
    console.error('Failed to get current tab cookies:', err);
    return '';
  }
}

// Get all cookies from browser and format as Netscape cookie file string
async function getAllCookiesForExport() {
  try {
    // Helper: get current cookie store ID (handles split incognito)
    const getCurrentCookieStoreId = async () => {
      // If the extension is in split incognito mode, return undefined to choose the default store.
      if (chrome.runtime.getManifest().incognito === 'split') return undefined;

      // Firefox supports the `tab.cookieStoreId` property.
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab.cookieStoreId) return tab.cookieStoreId;

      // Chrome does not support the `tab.cookieStoreId` property.
      const stores = await chrome.cookies.getAllCookieStores();
      return stores.find((store) => store.tabIds.includes(tab.id))?.id;
    };

    // Get all cookies (including partitioned) using the cookie extractor logic
    const getAllCookies = async (details) => {
      details = { ...details }; // copy
      details.storeId ??= await getCurrentCookieStoreId();
      const { partitionKey, ...detailsWithoutPartitionKey } = details;
      // Error handling for browsers that do not support partitionKey, such as chrome < 119.
      const cookiesWithPartitionKey = partitionKey
        ? await Promise.resolve()
            .then(() => chrome.cookies.getAll(details))
            .catch(() => [])
        : [];
      const cookies = await chrome.cookies.getAll(detailsWithoutPartitionKey);
      return [...cookies, ...cookiesWithPartitionKey];
    };

    const cookies = await getAllCookies({}); // no filter -> all cookies
    if (!cookies || cookies.length === 0) return '';

    // Netscape format mapper (copied from cookie-format.mjs)
    const jsonToNetscapeMapper = (cookiesArr) => {
      return cookiesArr.map(
        ({ domain, expirationDate, path, secure, name, value }) => {
          const includeSubDomain = !!domain?.startsWith('.');
          const expiry = expirationDate?.toFixed() ?? '0';
          const arr = [domain, includeSubDomain, path, secure, expiry, name, value];
          return arr.map((v) => (typeof v === 'boolean' ? v.toString().toUpperCase() : v));
        },
      );
    };

    const netscapeTable = jsonToNetscapeMapper(cookies);
    const lines = [
      '# Netscape HTTP Cookie File',
      '# https://curl.haxx.se/rfc/cookie_spec.html',
      '# This is a generated file! Do not edit.',
      '',
      ...netscapeTable.map((row) => row.join('\t')),
      '' // trailing newline
    ];
    return lines.join('\n');
  } catch (err) {
    console.error('Failed to get all cookies:', err);
    return '';
  }
}

// ── Server health ─────────────────────────────────────────────────────────────
async function checkServer() {
  try {
    if (!state.serverToken) state.serverToken = await startLocalServer();
    const r = await fetch(`${SERVER}/health`, {
      headers: { Authorization: `Bearer ${state.serverToken}` },
      signal: AbortSignal.timeout(2000)
    });
    const data = await r.json();
    setServerStatus(data.ok);
    return data.ok;
  } catch (error) {
    setServerStatus(false, error.message);
    return false;
  }
}

function setServerStatus(online, error = '') {
  state.serverOnline = online;
  const dot = document.getElementById('server-dot');
  const label = document.getElementById('server-label');
  dot.className = online ? 'online' : 'offline';
  label.textContent = online ? 'online' : (error.includes('native host') ? 'setup required' : 'offline');
  label.style.color = online ? 'var(--green)' : 'var(--red)';
  label.title = error;
}

// ── WebSocket for real-time updates ──────────────────────────────────────────
function connectWS() {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) return;
  try {
    if (!state.serverToken) return;
    state.ws = new WebSocket(WS_URL, [`grabit-auth-${state.serverToken}`]);
    state.ws.onopen = () => { clearTimeout(state.wsRetry); };
    state.ws.onmessage = (e) => {
      try { handleWSMessage(JSON.parse(e.data)); } catch {}
    };
    state.ws.onclose = () => {
      state.wsRetry = setTimeout(connectWS, 3000);
    };
    state.ws.onerror = () => state.ws.close();
  } catch {
    state.wsRetry = setTimeout(connectWS, 5000);
  }
}

function handleWSMessage(msg) {
  if (msg.type === 'queue_update') {
    state.serverQueue = msg.queue || [];
    mergeQueues();
    renderQueue();
    updateQueueBadge();
  }
  if (msg.type === 'download_progress') {
    updateQueueItemProgress(msg.id, msg.progress);
    if (msg.playlistDownloaded != null) {
      const queueItem = state.queue.find(item => item.id === msg.id);
      if (queueItem) {
        queueItem.options = queueItem.options || {};
        queueItem.options.playlistDownloaded = Number(msg.playlistDownloaded) || 0;
        if (msg.playlistTotal != null && Number(msg.playlistTotal) > 0) {
          queueItem.options.playlistTotal = Number(msg.playlistTotal);
        }
      }
      updateQueuePlaylistCount(msg.id, msg.playlistDownloaded, msg.playlistTotal);
    }
  }
  if (msg.type === 'download_complete') {
    toast(`${msg.channelName || msg.title || 'Video'} downloaded successfully!`, 'success');
    loadHistory();
  }
  if (msg.type === 'download_error') {
    toast('Download failed: ' + (msg.error || ''), 'error');
  }
  if (msg.type === 'slide_update') {
    // Slide DOM tracking removed — slide selection is user-driven via the slide grid
  }
  if (msg.type === 'playlist_progress') {
    if (
      msg.tabId === state.currentTabId &&
      getSizeMode() === 'Q' &&
      state.ytProbe?.playlistId === msg.playlistId &&
      state.ytProbe?.scanId === msg.scanId
    ) {
      updatePlaylistProgress(msg);
      savePlaylistProgress(state.currentTabId, msg.playlistId, {
        scanId: msg.scanId,
        completed: msg.completed,
        total: msg.total,
        skipped: msg.skipped || 0,
        partial: Boolean(msg.partial),
        missingSizeCount: msg.missingSizeCount || 0,
        videoTotals: msg.videoTotals || {},
        subtitleTotals: msg.subtitleTotals || {},
        audioTotals: msg.audioTotals || {},
        videoSizeIsEstimate: msg.videoSizeIsEstimate || {},
        subtitleSizeIsEstimate: msg.subtitleSizeIsEstimate || {},
        audioSizeIsEstimate: msg.audioSizeIsEstimate || {},
        totalDuration: msg.totalDuration || 0,
        subtitleInfo: msg.subtitleInfo || null,
        done: msg.done ?? false
      });
    }
  }
  if (msg.type === 'streams_updated') {
    if (state.activeTab === 'streams') loadStreams();
  }
  if (msg.type === 'offline_queue_update') {
    state.offlineQueue = msg.queue || [];
    mergeQueues();
    renderQueue();
    updateQueueBadge();
    syncStreamCardsFromQueue();
  }
  if (msg.type === 'stream_download_progress' && state.activeTab === 'streams') {
    updateStreamCardProgress(msg.streamUrl, msg.progress || {});
  }
  if (msg.type === 'stream_preview_error' && state.activeTab === 'streams') {
    // Keep this short; the detailed error remains in the extension service
    // worker console and a later hover can retry the preview.
    toast('Preview unavailable for this stream', 'error');
  }
}

chrome.runtime.onMessage.addListener(message => {
  if ([
    'streams_updated',
    'offline_queue_update',
    'stream_download_progress',
    'stream_preview_error'
  ].includes(message?.type)) {
    handleWSMessage(message);
  }
});

// ── Tab switching ─────────────────────────────────────────────────────────────
function initTabs() {
  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.tab;
      switchTab(tab);
    });
  });
}

function switchTab(tab) {
  state.activeTab = tab;
  document.querySelectorAll('.tab-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  document.querySelectorAll('.panel').forEach(p => p.classList.toggle('active', p.id === `panel-${tab}`));

  if (tab === 'queue')    loadQueue();
  if (tab === 'history')  loadHistory();
  if (tab === 'settings') loadSettings();
  if (tab === 'streams')  loadStreams();
}

// ── Current tab detection ─────────────────────────────────────────────────────
async function detectCurrentTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;

  state.currentTabId = tab.id;
  state.currentUrl = tab.url || '';

  if (!state.serverOnline) return;

  // Determine which platform panel to auto-focus
  const url = state.currentUrl;
  const isYT = /youtube\.com|youtu\.be/.test(url);
  const isIG = /instagram\.com/.test(url);

  if (isYT) {
    switchTab('youtube');
    probeYT(url);
  } else if (isIG) {
    switchTab('instagram');
    renderIG(url);
  } else {
    switchTab('generic');
    probeGeneric(url);
  }
}

// ── YouTube probing ───────────────────────────────────────────────────────────
async function probeYT(url) {
  const requestId = ++ytProbeRequestId;
  state.currentUrl = url;
  state.ytProbe = null;
  const sizeMode = getSizeMode();

  // Show loading skeleton
  document.getElementById('yt-loading').style.display = 'block';
  document.getElementById('yt-content').innerHTML = '';

  // Stage 1: instant
  let quick;
  try {
    quick = await api('GET', `/probe/quick?url=${encodeURIComponent(url)}`);
    if (requestId !== ytProbeRequestId) return;
    renderYTQuick(quick, url);
  } catch (error) {
    if (sizeMode === 'N') {
      document.getElementById('yt-loading').style.display = 'none';
      document.getElementById('yt-content').innerHTML =
        `<div class="empty"><p style="color:var(--red)">Could not identify media: ${escHtml(error.message)}</p></div>`;
      return;
    }
  }

  const isQuickPlaylist =
    quick?.contentType === 'playlist' || quick?.contentType === 'mix_playlist';
  if (sizeMode === 'N' && !isQuickPlaylist) {
    state.ytProbe = buildNoSizeYouTubeProbe(quick, url);
    document.getElementById('yt-loading').style.display = 'none';
    renderYTFull(state.ytProbe, url);
    return;
  }

  // Stage 2: deep probe
  try {
    const deep = await api('POST', '/probe/deep', {
      url,
      tabId: state.currentTabId,
      sizeMode
    });
    if (requestId !== ytProbeRequestId) return;
    state.ytProbe = deep;
    document.getElementById('yt-loading').style.display = 'none';
    renderYTFull(deep, url);

    // If it's a playlist, attempt to load saved progress and update UI
    if (deep.contentType === 'playlist' || deep.contentType === 'mix_playlist') {
      const saved = await loadPlaylistProgress(state.currentTabId, deep.playlistId || deep.title);
      if (saved && saved.scanId === deep.scanId) {
        // Create a message-like object for updatePlaylistProgress
        const msg = {
          playlistId: deep.playlistId || deep.title,
          tabId: state.currentTabId,
          scanId: saved.scanId,
          completed: saved.completed,
          total: saved.total,
          skipped: saved.skipped || 0,
          partial: Boolean(saved.partial),
          missingSizeCount: saved.missingSizeCount || 0,
          videoTotals: saved.videoTotals || {},
          subtitleTotals: saved.subtitleTotals || {},
          audioTotals: saved.audioTotals || {},
          videoSizeIsEstimate: saved.videoSizeIsEstimate || {},
          subtitleSizeIsEstimate: saved.subtitleSizeIsEstimate || {},
          audioSizeIsEstimate: saved.audioSizeIsEstimate || {},
          subtitleInfo: saved.subtitleInfo || null,
          totalDuration: saved.totalDuration || 0,
          done: saved.done ?? false // Assume still in progress unless we have a way to know
        };
        updatePlaylistProgress(msg);
      }
    }
  } catch (e) {
    if (requestId !== ytProbeRequestId) return;
    document.getElementById('yt-loading').style.display = 'none';
    document.getElementById('yt-content').innerHTML = `
      <div class="empty"><p style="color:var(--red)">Probe failed: ${e.message}</p></div>`;
  }
}

function buildNoSizeYouTubeProbe(quick, url) {
  const contentType = quick?.contentType || 'video';
  const isPlaylist = contentType === 'playlist' || contentType === 'mix_playlist';
  const heights = [2160, 1440, 1080, 720, 480, 360, 240, 144];
  const videoFormats = heights.map(height => ({
    label: `${height}p`,
    height,
    size: null,
    sizeIsEstimate: true,
    available: true,
    isRecommended: height === 720
  }));
  let playlistId = null;
  try {
    playlistId = new URL(url).searchParams.get('list');
  } catch {}

  return {
    platform: 'youtube',
    contentType,
    title: isPlaylist ? 'YouTube Playlist' : 'YouTube Media',
    playlistId,
    itemCount: undefined,
    duration: 0,
    videoFormats: isPlaylist ? [] : videoFormats,
    videoSubFormats: [],
    audioFormats: _defaultAudioFmts(),
    videoTotals: Object.fromEntries(heights.map(height => [height, null])),
    subtitleTotals: Object.fromEntries(heights.map(height => [height, null])),
    videoSubTotals: Object.fromEntries(heights.map(height => [height, null])),
    audioTotals: Object.fromEntries(['mp3', 'm4a', 'aac', 'opus', 'flac', 'wav', 'ogg'].map(format => [format, null])),
    subtitleInfo: { hasSubtitles: false, languages: [], subOverheadBytes: 0 },
    subtitleLangs: [],
    enriching: false,
    actions: quick?.actions || [],
    sizeMode: 'N'
  };
}

// ── YouTube render — Stage 1 (instant placeholder) ────────────────
function renderYTQuick(quick, url) {
  const typeLabel = {
    video:'Video', short:'Short', live:'Live', music:'Music',
    playlist:'Playlist', mix_playlist:'Mix Playlist'
  }[quick.contentType] || quick.contentType || 'Video';

  document.getElementById('yt-content').innerHTML = `
    <div class="media-card">
      <div class="media-card-inner">
        <div class="thumb-wrap thumb-placeholder">${icon('video', 28)}</div>
        <div class="media-meta">
          <div class="media-title" style="color:var(--text3)">Loading…</div>
          <div class="media-sub">
            <span class="pill yt">YouTube</span>
            <span class="pill">${typeLabel}</span>
          </div>
        </div>
      </div>
    </div>
    <div style="padding:14px 10px;color:var(--text3);font-size:12px;text-align:center">Fetching metadata…</div>`;
}

// ── YouTube render — Stage 2 (full probe result) ──────────────────
function renderYTFull(probe, url) {
  const isPlaylist = probe.contentType === 'playlist' || probe.contentType === 'mix_playlist';
  const isLive     = probe.contentType === 'live';
  const ageWarn    = probe.ageLimit >= 18 ? `<span class="pill" style="background:#b91c1c">18+</span>` : '';
  const liveLabel  = isLive ? `<span class="pill" style="background:#dc2626;color:#fff">🔴 LIVE</span>` : '';

  // Format upload date nicely: yt-dlp gives "YYYYMMDD"
  let dateStr = '';
  if (probe.uploadDate && !isLive) {
    const d = probe.uploadDate.toString();
    if (d.length === 8) dateStr = `<span class="pill">${d.slice(0,4)}-${d.slice(4,6)}-${d.slice(6,8)}</span>`;
  }

  const viewStr = probe.viewCount
    ? `<span class="pill">${fmtCount(probe.viewCount)} views</span>` : '';

  document.getElementById('yt-content').innerHTML = `
    <div class="media-card">
      <div class="media-card-inner">
        <div class="thumb-wrap">
          ${probe.thumbnail ? `<img src="${probe.thumbnail}" alt="" loading="lazy">` : icon('video', 28)}
        </div>
        <div class="media-meta">
          <div class="media-title" title="${escHtml(probe.title || '')}">${escHtml(probe.title || 'YouTube Media')}</div>
          <div class="media-sub">
            <span class="pill yt">YouTube</span>
            ${liveLabel}
            ${ageWarn}
            ${probe.duration ? `<span class="pill">${fmtDuration(probe.duration)}</span>` : ''}
            ${isPlaylist ? `<span class="pill blue">${probe.itemCount ?? '?'} videos</span>` : ''}
            ${dateStr}
            ${viewStr}
          </div>
          ${probe.uploader ? `<div style="font-size:11px;color:var(--text3);margin-top:3px">📺 ${escHtml(probe.uploader)}</div>` : ''}
        </div>
      </div>
    </div>
    <div id="yt-actions">
      ${renderSizeModeControl()}
      ${isPlaylist ? renderYTPlaylistUI(probe) : renderYTVideoTabs(probe)}
    </div>`;

  wireSizeModeControl();
  if (!isPlaylist) {
    // Set up subtitle language selector for video+subs panel
    const subsPanel = document.getElementById('yt-panel-subs');
    if (subsPanel) {
      const langs = (probe.subtitleInfo && probe.subtitleInfo.languages) || probe.subtitleLangs || [];
      const subtitleSelect = subsPanel.querySelector('#subtitle-lang-select');
      if (subtitleSelect) {
        // Set initial value - try to find English, otherwise use first available or default
        const defaultLang = (state.settings?.youtube?.autoSubtitleLang) || 'en';
        let selectedLang = defaultLang;

        // Try to find an English variant first
        const englishLang = langs.find(l =>
          l.code === 'en' ||
          l.code === 'en-US' ||
          l.code === 'en-GB'
        );

        if (englishLang) {
          selectedLang = englishLang.code;
        } else if (langs.length > 0) {
          // Use first available language if no English
          selectedLang = langs[0].code;
        }

        subtitleSelect.value = selectedLang;
        state.ytSubtitleLanguages = [selectedLang];

        subtitleSelect.addEventListener('change', () => {
          state.ytSubtitleLanguages = Array.from(subtitleSelect.selectedOptions, option => option.value);
        });
      }
    }
  }

  if (isPlaylist) wireYTPlaylist(probe, url);
  else            wireYTTabs(probe, url);
}

function escHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtCount(n) {
  if (!n) return '';
  if (n >= 1e9) return (n / 1e9).toFixed(1) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K';
  return String(n);
}

// ── YouTube tab bar (Video / Video+Subs / Audio) ──────────────────────────────
function renderYTVideoTabs(probe) {
  const subInfo = probe.subtitleInfo || {};
  const isPlaylist = probe.contentType === 'playlist' || probe.contentType === 'mix_playlist';
  const hasSubs = !isPlaylist && (subInfo.hasSubtitles || probe.hasSubtitles);
  const langCount = !isPlaylist ? (subInfo.languages || probe.subtitleLangs || []).length : 0;

  return `
    <div class="yt-tab-bar">
      <button class="yt-tab active" data-yttab="video">📹 Video</button>
      <button class="yt-tab" data-yttab="subs"
        title="${hasSubs ? 'Download video with embedded subtitles' : 'No subtitles detected'}">
        🎬 Video+Subs${langCount ? ` <span style="font-size:10px;opacity:.7">(${langCount})</span>` : ''}
      </button>
      <button class="yt-tab" data-yttab="audio">🎵 Audio</button>
    </div>
    <div class="yt-tab-panel" id="yt-panel-video">${renderYTVideoPanel(probe)}</div>
    <div class="yt-tab-panel" id="yt-panel-subs" style="display:none">${renderYTSubsPanel(probe)}</div>
    <div class="yt-tab-panel" id="yt-panel-audio" style="display:none">${renderYTAudioPanel(probe)}</div>`;
}

// ── Video panel ───────────────────────────────────────────────────────────────
function dedupeByHeight(list) {
  // Collapse multiple formats with the same height (e.g. 720p mp4 + 720p webm)
  // into a single row, keeping the variant with the largest known size.
  const byHeight = new Map();
  for (const f of list) {
    const key = f.height || 'best';
    const existing = byHeight.get(key);
    if (!existing || (f.size || 0) > (existing.size || 0)) byHeight.set(key, f);
  }
  return Array.from(byHeight.values());
}

function renderYTVideoPanel(probe) {
  let formats = (probe.videoFormats || []).slice();
  formats = dedupeByHeight(formats);
  // Sort by height descending
  formats.sort((a, b) => (b.height || 0) - (a.height || 0));
  if (formats.length === 0) return '<div style="padding:10px;color:var(--text3);font-size:12px">No video formats detected</div>';

  const rows = formats.map((f, i) => `
    <button class="yt-quality-row${!f.available ? ' yt-q-disabled' : ''}"
      ${f.available ? `data-yt-action="download_video" data-quality="${f.height || 'best'}"` : 'disabled'}>
      <span class="yt-q-idx">[${i}]</span>
      <span class="yt-q-label">${f.height}p</span>
      <span class="yt-q-size">${sizeText(f.size, f.sizeIsEstimate)}</span>
    </button>`).join('');

  return `
    <div class="yt-quality-label">Select quality — merged video+audio:</div>
    <div class="yt-quality-list">${rows}</div>`;
}

function videoRow(f, idx) {
  const badgeHtml = (f.badges || []).map(b =>
    `<span style="font-size:9px;background:#7c3aed;color:#fff;border-radius:3px;padding:1px 4px;margin-left:3px">${b}</span>`
  ).join('');

  const meta = [
    f.codec  ? `<span style="color:var(--text3);font-size:10px">${f.codec}</span>` : '',
    f.fps    ? `<span style="color:var(--text3);font-size:10px">${f.fps}fps</span>` : '',
    f.bitrate? `<span style="color:var(--text3);font-size:10px">${f.bitrate}kbps</span>` : '',
  ].filter(Boolean).join(' · ');

  return `<button class="yt-quality-row${f.isRecommended ? ' yt-q-star' : ''}${!f.available ? ' yt-q-disabled' : ''}"
    ${f.available ? `data-yt-action="download_video" data-quality="${f.isRecommended ? 'recommended' : (f.height || 'best')}"` : 'disabled'}>
    <span class="yt-q-idx">[${idx}]</span>
    <span class="yt-q-label">
      ${f.label}${f.isRecommended ? ' ⭐' : ''}${badgeHtml}
      ${meta ? `<br><span style="font-weight:400">${meta}</span>` : ''}
    </span>
    <span class="yt-q-size">${f.available ? sizeText(f.size, f.sizeIsEstimate) : 'N/A'}</span>
  </button>`;
}

// ── Video+Subs panel ──────────────────────────────────────────────────────────
function renderYTSubsPanel(probe) {
  const subInfo = probe.subtitleInfo || {};
  const isPlaylist = probe.contentType === 'playlist' || probe.contentType === 'mix_playlist';
  const hasSubs = !isPlaylist && (subInfo.hasSubtitles || probe.hasSubtitles);

  // If playlist, show a message that this feature is not available
  if (isPlaylist) {
    return `<div style="padding:14px 10px;color:var(--text3);font-size:12px;text-align:center">
      Video+subtitles download is not available for playlists.<br>
      Use the Video tab to download individual videos with subtitles.
    </div>`;
  }

  if (!hasSubs) return `<div style="padding:14px 10px;color:var(--text3);font-size:12px;text-align:center">
    Subtitles not available</div>`;

  const langs = subInfo.languages || [];
  let formats = (probe.videoSubFormats || probe.videoFormats || []).slice();
  formats = dedupeByHeight(formats);
  // Sort by height descending
  formats.sort((a, b) => (b.height || 0) - (a.height || 0));

  // Determine default subtitle language from settings or fallback to 'en'
  const defaultLang = (state.settings?.youtube?.autoSubtitleLang) || 'en';

  // Language selector (dropdown) showing all languages directly
  const langSelect = langs.length ? `
    <div class="yt-quality-label" style="margin-top:8px">Subtitle language:</div>
    <select id="subtitle-lang-select" multiple size="4" style="width:100%;padding:4px 6px;border-radius:4px;border:1px solid var(--border);background:var(--bg3);color:var(--text);font-size:12px;">
      ${langs.map(l => {
        const label = `${escHtml(l.name || l.code)}${l.isAuto ? ' (auto)' : ' (manual)'}`;
        // Pre-select English if available, otherwise first language
        const isSelected = langs.some(l => l.code === 'en' || l.code === 'en-US' || l.code === 'en-GB')
                          ? (l.code === 'en' || l.code === 'en-US' || l.code === 'en-GB')
                          : l.code === defaultLang;
        return `<option value="${escHtml(l.code)}" ${isSelected ? 'selected' : ''}>${label}</option>`;
      }).join('')}
    </select>` : '';

  const vidRows = formats.map((f, i) => `
    <button class="yt-quality-row${!f.available ? ' yt-q-disabled' : ''}"
      ${f.available ? `data-yt-action="download_video_subs" data-quality="${f.height || 'best'}"` : 'disabled'}>
      <span class="yt-q-idx">[${i}]</span>
      <span class="yt-q-label">${f.height}p</span>
      <span class="yt-q-size">${sizeText(f.size, f.sizeIsEstimate)}</span>
    </button>`).join('');

  const subsOnlyRow = `
    <button class="yt-quality-row yt-q-special" data-yt-action="download_subs_only" data-quality="best">
      <span class="yt-q-idx">[${formats.length}]</span>
      <span class="yt-q-label">Subtitles Only</span>
      <span class="yt-q-size">${langs.length} lang${langs.length !== 1 ? 's' : ''}</span>
    </button>`;

  return `
    ${langSelect}
    <div class="yt-quality-label">Video quality + embedded subtitles:</div>
    <div class="yt-quality-list">${vidRows}${subsOnlyRow}</div>`;
}

// ── Audio panel ───────────────────────────────────────────────────────────────
function renderYTAudioPanel(probe) {
  const fmts = probe.audioFormats || _defaultAudioFmts();

  const rows = fmts.map(f => {
    const directTag = f.isDirect
      ? `<span style="font-size:9px;background:#065f46;color:#d1fae5;border-radius:3px;padding:1px 4px;margin-left:4px">direct copy</span>` : '';
    const meta = [
      f.codec      ? `<span style="color:var(--text3);font-size:10px">${f.codec}</span>` : '',
      f.bitrate    ? `<span style="color:var(--text3);font-size:10px">${f.bitrate}kbps</span>` : '',
      f.sampleRate ? `<span style="color:var(--text3);font-size:10px">${(f.sampleRate/1000).toFixed(1)}kHz</span>` : '',
    ].filter(Boolean).join(' · ');

    return `<button class="yt-quality-row${f.star ? ' yt-q-star' : ''}" data-yt-action="download_audio" data-audiofmt="${f.fmt}">
      <span class="yt-q-label">
        ${f.label}${f.star ? ' ⭐' : ''}${directTag}
        ${meta ? `<br><span style="font-weight:400">${meta}</span>` : ''}
      </span>
      <span class="yt-q-size">${sizeText(f.size, f.sizeIsEstimate)}</span>
    </button>`;
  }).join('');

  return `
    <div class="yt-quality-label">Audio format — extracted from video stream:</div>
    <div class="yt-quality-list">${rows}</div>`;
}

function _defaultAudioFmts() {
  return ['mp3','m4a','aac','opus','flac','wav','ogg'].map((fmt, i) => ({
    fmt, label: {mp3:'MP3',m4a:'M4A',aac:'AAC',opus:'Opus',flac:'FLAC',wav:'WAV',ogg:'Ogg Vorbis'}[fmt],
    star: i === 0, size: null, isDirect: false, bitrate: null, codec: null, sampleRate: null
  }));
}

// ── Playlist panel ────────────────────────────────────────────────────────────
function renderYTPlaylistUI(probe) {
  const vt = probe.videoTotals || {};
  const st = probe.subtitleTotals || {};
  const at = probe.audioTotals || {};
  const cnt = probe.itemCount    ?? '?';
  const dur = probe.duration     ? `· ${fmtDuration(probe.duration)}` : '';
  const langs = (probe.subtitleInfo && probe.subtitleInfo.languages) || probe.subtitleLangs || [];
  const defaultLang = (state.settings?.youtube?.autoSubtitleLang) || 'en';
  const entries = Array.isArray(probe.entries) ? probe.entries : [];
  const selectionDefault = entries.length ? `1-${entries.length}` : '';

  const sizeStatus = probe.sizeMode === 'N'
    ? 'Sizes off'
    : probe.sizeMode === 'A'
      ? 'Average estimate'
      : probe.enriching
        ? 'Calculating…'
        : probe.partial
          ? `Partial (${probe.skipped || 0} skipped, ${probe.missingSizeCount || 0} sizes unavailable)`
          : probe.done
            ? 'Sizes ready'
            : 'Sizes pending';
  const loading = `<span id="pl-loading-tag" style="font-size:10px;color:var(--text3)"> ${sizeStatus}</span>`;

  const qualities = [
    { h: 2160, label: '4K'    },
    { h: 1080, label: '1080p' },
    { h: 720,  label: '720p'  },
    { h: 480,  label: '480p'  },
  ];

  // Video-only rows
  const videoRows = qualities.map(({ h, label }) => `
    <button class="yt-quality-row" data-pl-action="download_playlist" data-quality="${h}">
      <span class="yt-q-label">${label}</span>
      <span class="yt-q-size" id="pl-v-${h}" title="Total size for all ${cnt} videos">${sizeText(vt[h], probe.videoSizeIsEstimate?.[h])}</span>
    </button>`).join('');

  // Video + subtitles rows
  // const defaultLang = (state.settings?.youtube?.autoSubtitleLang) || 'en';
  const subsVideoRows = qualities.map(({ h, label }) => `
    <button class="yt-quality-row" data-pl-action="download_playlist_subs" data-quality="${h}">
      <span class="yt-q-label">${label}</span>
      <span class="yt-q-size" id="pl-vs-${h}" title="Total size for all ${cnt} videos">${sizeText(probe.videoSubTotals?.[h] ?? ((probe.videoTotals?.[h] || 0) + (probe.subtitleTotals?.[h] || 0)), true)}</span>
    </button>`).join('');

  // Audio-only rows
  const audioRows = [
    { fmt: 'mp3',  label: 'MP3'  },
    { fmt: 'm4a',  label: 'M4A'  },
    { fmt: 'opus', label: 'Opus' },
    { fmt: 'flac', label: 'FLAC' },
  ].map(({ fmt, label }) => `
    <button class="yt-quality-row" data-pl-action="download_playlist_audio" data-audiofmt="${fmt}">
      <span class="yt-q-label">${label}</span>
      <span class="yt-q-size" id="pl-a-${fmt}" title="Total audio size">${sizeText(at[fmt], probe.audioSizeIsEstimate?.[fmt])}</span>
    </button>`).join('');

  const progressBar = `
    <div id="pl-progress-bar" style="display:none;margin-top:8px">
      <div style="height:3px;background:var(--border);border-radius:2px">
        <div id="pl-progress-fill" style="height=3px;background:var(--accent);border-radius:2px;width:0%;transition:width .3s"></div>
      </div>
      <div id="pl-progress-label" style="font-size:10px;color:var(--text3);margin-top:3px;text-align:right"></div>
    </div>`;

  return `
    <div class="yt-quality-label" style="margin-bottom:6px">
      Playlist — ${cnt} videos ${dur}
      ${loading}
    </div>

    <!-- Tab bar: same style as single-video tabs -->
    <div class="yt-tab-bar">
      <button class="yt-tab active" data-pl-tab="video">📹 VIDEOS</button>
      <button class="yt-tab" data-pl-tab="subs">Video+Subs</button>
      <button class="yt-tab" data-pl-tab="audio">Audio</button>
    </div>

    <!-- Video panel -->
    <div class="yt-tab-panel" id="pl-panel-video">
      <div class="yt-quality-label">VIDEOS — choose playlist positions to download:</div>
      <div class="playlist-selection">
        <div class="playlist-selection-controls">
          <input id="playlist-video-selection" class="url-input" value="${selectionDefault}"
            placeholder="Example: 1,2,4-9 or 9-1" aria-label="Playlist video numbers and ranges">
          <button type="button" class="qi-btn" id="playlist-select-all">All</button>
          <button type="button" class="qi-btn" id="playlist-select-none">None</button>
        </div>
        <div id="playlist-selection-status" class="playlist-selection-status" aria-live="polite"></div>
        <div id="playlist-video-preview" class="playlist-video-list"></div>
      </div>
      <div class="yt-quality-label">Select quality for selected videos:</div>
      <div class="yt-quality-list">${videoRows}</div>
      ${progressBar}
    </div>

    <!-- Video + Subs panel -->
    <div class="yt-tab-panel" id="pl-panel-subs" style="display:none">
      ${langs.length === 0 ? `
        <div style="padding:14px 10px;color:var(--text3);font-size:12px;text-align:center">
          Subtitles not available
        </div>
      ` : `
        <div class="yt-quality-label">Select quality — selected videos with embedded subtitles:</div>
        <div class="settings-row" style="padding:4px 0 6px;align-items:center;gap:8px">
          <div class="settings-label" style="font-size:11px;white-space:nowrap">Subtitle language</div>
          <select id="pl-subtitle-lang" class="settings-select" multiple size="3" style="max-width:140px">
            ${langs.map(l => {
              const label = `${escHtml(l.name || l.code)}${l.isAuto ? ' (auto)' : ' (manual)'}`;
              return `<option value="${escHtml(l.code)}" ${l.code === defaultLang ? 'selected' : ''}>${label}</option>`;
            }).join('')}
          </select>
        </div>
        <div class="yt-quality-list">${subsVideoRows}</div>
        ${progressBar.replace(/id="pl-progress/g, 'id="pl-progress-subs')}
      `}
    </div>

    <!-- Audio panel -->
    <div class="yt-tab-panel" id="pl-panel-audio" style="display:none">
      <div class="yt-quality-label">Select audio format — selected videos, audio only:</div>
      <div class="yt-quality-list">${audioRows}</div>
    </div>`;
}

/**
 * Called from handleWSMessage when a `playlist_progress` event arrives.
 * Updates the size cells and progress bar without re-rendering the whole panel.
 */
function updatePlaylistProgress(msg) {
  const vt = msg.videoTotals || {};
  const st = msg.subtitleTotals || {};
  const at = msg.audioTotals || {};

  // Keep the live playlist totals in the main probe state.
  // This is important because renderYTFull() uses state.ytProbe.
  if (state.ytProbe) {
    state.ytProbe.videoTotals = { ...vt };
    state.ytProbe.subtitleTotals = { ...st };
    state.ytProbe.audioTotals = { ...at };
    state.ytProbe.videoSizeIsEstimate = msg.videoSizeIsEstimate || {};
    state.ytProbe.subtitleSizeIsEstimate = msg.subtitleSizeIsEstimate || {};
    state.ytProbe.audioSizeIsEstimate = msg.audioSizeIsEstimate || {};
    state.ytProbe.partial = Boolean(msg.partial);
    state.ytProbe.skipped = msg.skipped || 0;
    state.ytProbe.missingSizeCount = msg.missingSizeCount || 0;
    state.ytProbe.enriching = !msg.done;
    state.ytProbe.done = Boolean(msg.done);

    if (msg.done && !msg.partial && msg.totalDuration > 0) {
      state.ytProbe.duration = msg.totalDuration;
    }
  }
  // Update playlist subtitle information discovered by the worker.
  if (msg.subtitleInfo && state.ytProbe) {
    state.ytProbe.subtitleInfo = msg.subtitleInfo;
    state.ytProbe.subtitleLangs =
      (msg.subtitleInfo.languages || []).map(l => l.code);
    state.ytProbe.hasSubtitles =
      Boolean(msg.subtitleInfo.hasSubtitles);
  }

  // Update size cells in both Video and Video+Subs panels
  for (const [h, videoBytes] of Object.entries(vt)) {
    // Update Video tab
    if (videoBytes > 0) {
      const videoEl = document.getElementById(`pl-v-${h}`);
      if (videoEl) videoEl.textContent = sizeText(videoBytes, msg.videoSizeIsEstimate?.[h], !msg.done || msg.partial);
    }

    // Update Video+Subs tab: video size + subtitle overhead
    const subtitleBytes = st[h] || 0;
    const totalBytes = videoBytes + subtitleBytes;
    if (totalBytes > 0) {
      const subsEl = document.getElementById(`pl-vs-${h}`);
      if (subsEl) subsEl.textContent = sizeText(totalBytes, true, !msg.done || msg.partial);
    }
  }

  // Update audio sizes
  for (const [fmt, bytes] of Object.entries(at)) {
    if (bytes > 0) {
      const el = document.getElementById(`pl-a-${fmt}`);
      if (el) el.textContent = sizeText(bytes, msg.audioSizeIsEstimate?.[fmt], !msg.done || msg.partial);
    }
  }

  // ── Subtitle information from playlist worker ───────────────────────
  if (msg.subtitleInfo) {
    const subtitleInfo = msg.subtitleInfo;

    if (state.ytProbe) {
      state.ytProbe.subtitleInfo = subtitleInfo;
      state.ytProbe.subtitleLangs =
        (subtitleInfo.languages || []).map(l => l.code);
      state.ytProbe.hasSubtitles =
        Boolean(subtitleInfo.hasSubtitles &&
                subtitleInfo.languages?.length);
    }

    // Once scanning is complete, rebuild the playlist UI so the
    // Video+Subs tab receives the discovered languages.
    if (msg.done && state.ytProbe) {
      renderYTFull(state.ytProbe, state.currentUrl);
    }
  }

  // Progress bars
  const updateBar = (barId, fillId, labelId) => {
    const bar = document.getElementById(barId);
    const fill = document.getElementById(fillId);
    const label = document.getElementById(labelId);

    if (!bar || !msg.total) return;

    bar.style.display = msg.done ? 'none' : 'block';

    const scanned = Math.min(msg.total, (msg.completed || 0) + (msg.skipped || 0));
    const pct = Math.round((scanned / msg.total) * 100);

    if (fill) fill.style.width = pct + '%';

    if (label) {
      label.textContent = msg.done
        ? (msg.partial ? `Finished; ${msg.skipped} skipped, ${msg.missingSizeCount || 0} sizes unavailable` : 'Complete')
        : `Sizing ${scanned}/${msg.total} videos (${pct}%)…`;
    }
  };

  updateBar(
    'pl-progress-bar',
    'pl-progress-fill',
    'pl-progress-label'
  );

  updateBar(
    'pl-progress-subs-bar',
    'pl-progress-subs-fill',
    'pl-progress-subs-label'
  );

  const statusTag = document.getElementById('pl-loading-tag');
  if (statusTag) {
    statusTag.textContent = msg.done
      ? (msg.partial
        ? ` Partial (${msg.skipped} skipped, ${msg.missingSizeCount || 0} sizes unavailable)`
        : ' Sizes ready')
      : ` Sizing ${Math.min(msg.total, (msg.completed || 0) + (msg.skipped || 0))}/${msg.total}…`;
  }

  // Update total duration
  if (msg.totalDuration) {
    const probeDur = document.getElementById('pl-duration');
    if (probeDur) {
      probeDur.textContent = fmtDuration(msg.totalDuration);
    }
  }
}

// ── Wire-up ───────────────────────────────────────────────────────────────────
function wireYTTabs(probe, url) {
  document.querySelectorAll('.yt-tab:not([disabled])').forEach(tab => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.yt-tab').forEach(t => t.classList.remove('active'));
      tab.classList.add('active');
      ['video', 'subs', 'audio'].forEach(n => {
        const p = document.getElementById(`yt-panel-${n}`);
        if (p) p.style.display = tab.dataset.yttab === n ? 'block' : 'none';
      });
    });
  });

  document.querySelectorAll('[data-yt-action]').forEach(btn => {
    btn.addEventListener('click', () => {
      const action = btn.dataset.ytAction;
      const opts   = {
        quality: btn.dataset.quality,
        format: btn.dataset.audiofmt,
        channelName: probe.uploader || ''
      };
      // If subtitle-related action, add selected subtitle language
      if (action === 'download_video_subs' || action === 'download_subs_only') {
        const languages = state.ytSubtitleLanguages || [];
        if (languages.length) opts.subtitleLanguages = languages;
      }
      startDownload({ url, action, platform: 'youtube', title: probe.title, options: opts });
    });
  });
}

function wireYTPlaylist(probe, url) {
  const entries = Array.isArray(probe.entries) ? probe.entries : [];
  const selectionInput = document.getElementById('playlist-video-selection');
  const selectionStatus = document.getElementById('playlist-selection-status');
  const preview = document.getElementById('playlist-video-preview');

  const renderSelectionPreview = () => {
    if (!selectionInput || !selectionStatus || !preview) return;
    try {
      const positions = parsePlaylistSelectionForUi(selectionInput.value, entries.length);
      if (!entries.length) {
        selectionStatus.textContent = 'The video list is unavailable. Re-open the playlist after its videos load.';
        preview.innerHTML = '';
        return;
      }
      selectionStatus.textContent = `${positions.length} of ${entries.length} videos selected`;
      preview.innerHTML = positions.map(position => {
        const entry = entries[position - 1];
        const thumbnail = safeImageUrl(entry.thumbnail);
        return `<div class="playlist-video-row">
          <span class="playlist-video-position">${position}.</span>
          <div class="playlist-video-thumbnail">${thumbnail ? `<img src="${escHtml(thumbnail)}" alt="" loading="lazy">` : ''}</div>
          <span class="playlist-video-title" title="${escHtml(entry.title || '')}">${escHtml(entry.title || `Video ${position}`)}</span>
        </div>`;
      }).join('');
    } catch (error) {
      selectionStatus.textContent = error.message;
      preview.innerHTML = '';
    }
  };

  selectionInput?.addEventListener('input', renderSelectionPreview);
  document.getElementById('playlist-select-all')?.addEventListener('click', () => {
    if (!selectionInput) return;
    selectionInput.value = entries.length ? `1-${entries.length}` : '';
    renderSelectionPreview();
  });
  document.getElementById('playlist-select-none')?.addEventListener('click', () => {
    if (!selectionInput) return;
    selectionInput.value = '';
    renderSelectionPreview();
  });
  renderSelectionPreview();

  // Tab switching
document.querySelectorAll('[data-pl-tab]').forEach(tab => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('[data-pl-tab]').forEach(t =>
      t.classList.remove('active')
    );

    tab.classList.add('active');

    ['video', 'subs', 'audio'].forEach(name => {
      const panel = document.getElementById(`pl-panel-${name}`);
      if (panel) {
        panel.style.display =
          tab.dataset.plTab === name ? 'block' : 'none';
      }
    });

    // When Video+Subs is opened, always enable subtitles.
    if (tab.dataset.plTab === 'subs') {
      const select = document.getElementById('pl-subtitle-lang');

      if (select) {
        // English is the default.
        const english =
          Array.from(select.options).find(o =>
            o.value === 'en' ||
            o.value === 'en-US' ||
            o.value === 'en-GB'
          );

        if (english) {
          select.value = english.value;
        } else if (select.options.length > 0 && !select.value) {
          select.selectedIndex = 0;
        }
      }
    }
  });
});

  // Set up playlist subtitle language selector
  const plSubtitleSelect = document.getElementById('pl-subtitle-lang');
  if (plSubtitleSelect) {
    const langs = (probe.subtitleInfo && probe.subtitleInfo.languages) || probe.subtitleLangs || [];
    const defaultLang = (state.settings?.youtube?.autoSubtitleLang) || 'en';

    // Set initial value - try to find English, otherwise use first available or default
    let selectedLang = defaultLang;

    // Try to find an English variant first
    const englishLang = langs.find(l =>
      l.code === 'en' ||
      l.code === 'en-US' ||
      l.code === 'en-GB'
    );

    if (englishLang) {
      selectedLang = englishLang.code;
    } else if (langs.length > 0) {
      // Use first available language if no English
      selectedLang = langs[0].code;
    }

      const hasSelectedOption = Array.from(plSubtitleSelect.options)
        .some(option => option.value === selectedLang);

      if (hasSelectedOption) {
        plSubtitleSelect.value = selectedLang;
      } else if (plSubtitleSelect.options.length > 0) {
        plSubtitleSelect.selectedIndex = 0;
      }

      console.log(
        '[PlaylistSubs UI] initialized:',
        plSubtitleSelect.value,
        'options:',
        Array.from(plSubtitleSelect.options).map(o => o.value)
      );
  }

  // Download actions
document.querySelectorAll('[data-pl-action]').forEach(btn => {
  btn.addEventListener('click', () => {
    const action = btn.dataset.plAction;
    let selectedPositions;
    try {
      selectedPositions = parsePlaylistSelectionForUi(
        selectionInput?.value || '',
        entries.length
      );
    } catch (error) {
      toast(error.message, 'error');
      return;
    }
    if (!selectedPositions.length) {
      toast('Select at least one playlist video first.', 'error');
      return;
    }

    const options = {
      quality: btn.dataset.quality || '720',
      format: btn.dataset.audiofmt || 'mp3'
    };

    if (action === 'download_playlist_subs') {
      const langInput = document.getElementById('pl-subtitle-lang');
      const selectedLanguages = Array.from(langInput?.selectedOptions || [], option => option.value);
      options.subtitleLanguages = selectedLanguages.length ? selectedLanguages : ['en'];
      options.subLang = options.subtitleLanguages.join(',');
      options.subtitleLang = options.subtitleLanguages[0];
      options.subtitles = true;
    }

    startDownload({
      url,
      action,
      platform: 'youtube',
      title: probe.title,
      options: {
        ...options,
        playlistSelection: selectionInput?.value || '',
        playlistName: probe.title,
        channelName: probe.uploader || '',
        playlistTotal: selectedPositions.length,
        playlistDownloaded: 0
      }
    });
  });
});
}

function parsePlaylistSelectionForUi(expression, maxPosition) {
  const input = String(expression || '').trim();
  if (!input) return [];
  if (!Number.isSafeInteger(maxPosition) || maxPosition < 1) {
    throw new Error('The playlist video list is unavailable.');
  }

  const selected = [];
  const seen = new Set();
  const addPosition = position => {
    if (!Number.isSafeInteger(position) || position < 1 || position > maxPosition) {
      throw new Error(`Video number must be between 1 and ${maxPosition}.`);
    }
    if (!seen.has(position)) {
      seen.add(position);
      selected.push(position);
      if (selected.length > 10000) throw new Error('Select no more than 10000 videos at once.');
    }
  };

  const tokens = input.split(',').map(token => token.trim()).filter(Boolean);
  if (!tokens.length) throw new Error('Enter video numbers or ranges.');
  for (const token of tokens) {
    const range = /^(\d+)\s*-\s*(\d+)$/.exec(token);
    if (range) {
      const start = Number(range[1]);
      const end = Number(range[2]);
      if (start < 1 || end < 1 || start > maxPosition || end > maxPosition) {
        throw new Error(`Video range "${token}" must be between 1 and ${maxPosition}.`);
      }
      const step = start <= end ? 1 : -1;
      for (let position = start; ; position += step) {
        addPosition(position);
        if (position === end) break;
      }
    } else if (/^\d+$/.test(token)) {
      addPosition(Number(token));
    } else {
      throw new Error(`Invalid video number or range: "${token}".`);
    }
  }
  return selected;
}

function safeImageUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? url.href : '';
  } catch {
    return '';
  }
}

// ── Web Stream Detection ──────────────────────────────────────────────────────
const TYPE_COLOURS = {
  HLS:  { bg: '#fef3c7', border: '#d97706', text: '#92400e' },
  DASH: { bg: '#ede9fe', border: '#7c3aed', text: '#4c1d95' },
  HDS:  { bg: '#e0e7ff', border: '#4338ca', text: '#312e81' },
  MSS:  { bg: '#cffafe', border: '#0891b2', text: '#164e63' },
  MP4:  { bg: '#dcfce7', border: '#16a34a', text: '#14532d' },
  WebM: { bg: '#dbeafe', border: '#2563eb', text: '#1e3a8a' },
  MKV:  { bg: '#f0fdf4', border: '#15803d', text: '#14532d' },
  MOV:  { bg: '#fdf2f8', border: '#9d174d', text: '#500724' },
  TS:   { bg: '#fef9c3', border: '#ca8a04', text: '#713f12' },
  FLV:  { bg: '#fce7f3', border: '#db2777', text: '#831843' },
};

function typeBadge(type) {
  const s = TYPE_COLOURS[type] || { bg: '#f3f4f6', border: '#6b7280', text: '#111827' };
  return `<span style="font-size:10px;font-weight:700;background:${s.bg};color:${s.text};border:1px solid ${s.border};border-radius:4px;padding:1px 6px">${type}</span>`;
}

async function loadStreams() {
  const c = document.getElementById('streams-content');
  if (!c) return;
  c.innerHTML = '<div style="padding:14px;color:var(--text3);font-size:12px;text-align:center">Scanning page…</div>';

  let streams = [], tabId = null;
  try {
    const resp = await new Promise((res, rej) => {
      chrome.runtime.sendMessage({ type: 'GET_STREAMS' }, (r) => {
        if (chrome.runtime.lastError) rej(chrome.runtime.lastError);
        else res(r);
      });
    });
    streams = resp?.streams || [];
    tabId   = resp?.tabId;
  } catch (e) {
    c.innerHTML = `<div style="padding:14px;color:var(--red);font-size:12px">Error: ${e.message}</div>`;
    return;
  }

  renderStreams(c, streams);
}

function renderStreams(container, streams) {
  if (!streams.length) {
    container.innerHTML = `
      <div style="padding:20px 16px;text-align:center">
        <div style="font-size:28px;margin-bottom:8px">📡</div>
        <div style="font-weight:600;font-size:13px;margin-bottom:6px">No streams detected yet</div>
        <div style="color:var(--text3);font-size:12px;line-height:1.5">
          Play or hover over a video on this page,<br>then click 🔄 to refresh.
        </div>
      </div>`;
    return;
  }

  container.innerHTML = streams.map((stream, index) => streamCard(stream, index)).join('');

  // Stream-tab downloads: trigger via service worker and track in queue
  container.querySelectorAll('.stream-download').forEach(btn => {
    btn.addEventListener('click', async () => {
      const streamUrl = btn.dataset.url;
      const streamIndex = btn.dataset.streamIndex;
      const card = container.querySelector(`.stream-card[data-stream-index="${streamIndex}"]`);
      const qualityPicker = container.querySelector(`.stream-quality-picker[data-stream-index="${streamIndex}"]`);
      const variantId = qualityPicker?.dataset.variantId || '';
      const abortBtn = container.querySelector(`.stream-abort[data-stream-index="${streamIndex}"]`);
      const progressBar = card?.querySelector('.stream-progress-bar');

      btn.disabled = true;
      btn.style.opacity = '0.5';
      if (abortBtn) abortBtn.style.display = 'block';
      if (progressBar) progressBar.style.display = 'block';

      try {
        const result = await new Promise((resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error('Request timed out')), 30000);
          chrome.runtime.sendMessage(
            { type: 'DOWNLOAD_STREAM_OFFLINE', streamUrl, variantId },
            (result) => {
              clearTimeout(timeout);
              if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
              else if (!result?.ok) reject(new Error(result?.error || 'Failed'));
              else resolve(result);
            }
          );
        });
        if (result.jobId && abortBtn) abortBtn.dataset.jobId = result.jobId;
        if (result.serverQueueId) {
          if (abortBtn) abortBtn.style.display = 'none';
          toast('Added to the local downloader queue', 'success');
        } else {
          toast('Stream download started', 'success');
        }
        setTimeout(() => switchTab('queue'), 500);
      } catch (error) {
        console.error('[Stream] Download error:', error);
        toast(`Error: ${error.message}`, 'error');
        btn.disabled = false;
        btn.style.opacity = '1';
        if (abortBtn) abortBtn.style.display = 'none';
        if (progressBar) progressBar.style.display = 'none';
      }
    });
  });

  // Stream abort button
  container.querySelectorAll('.stream-abort').forEach(btn => {
    btn.addEventListener('click', async () => {
      const jobId = btn.dataset.jobId;
      const streamIndex = btn.dataset.streamIndex;
      if (!jobId) { toast('Cannot cancel', 'error'); return; }
      try {
        await new Promise((resolve, reject) => {
          chrome.runtime.sendMessage(
            { type: 'OFFLINE_STREAM_QUEUE_ACTION', action: 'cancel', id: jobId },
            result => {
              if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
              else if (!result?.ok) reject(new Error(result?.error || 'The stream download could not be cancelled.'));
              else resolve(result);
            }
          );
        });
        toast('Cancelled', 'success');
        const card = container.querySelector(`.stream-card[data-stream-index="${streamIndex}"]`);
        const downloadBtn = card?.querySelector('.stream-download');
        if (downloadBtn) { downloadBtn.disabled = false; downloadBtn.style.opacity = '1'; }
        btn.style.display = 'none';
        const progressBar = card?.querySelector('.stream-progress-bar');
        if (progressBar) { progressBar.style.display = 'none'; progressBar.querySelector('.stream-progress-fill').style.width = '0%'; }
        btn.dataset.jobId = '';
        loadQueue();
      } catch (error) {
        toast('Cancel failed: ' + error.message, 'error');
      }
    });
  });
  container.querySelectorAll('.stream-quality-picker').forEach(picker => {
    picker.addEventListener('click', () => {
      const wrap = picker.closest('.stream-quality-wrap');
      const shouldOpen = !wrap.classList.contains('open');
      container.querySelectorAll('.stream-quality-wrap.open').forEach(item => {
        item.classList.remove('open'); item.closest('.stream-card')?.classList.remove('quality-open');
      });
      if (shouldOpen) { wrap.classList.add('open'); wrap.closest('.stream-card')?.classList.add('quality-open'); }
    });
  });
  container.querySelectorAll('.stream-quality-option').forEach(option => {
    option.addEventListener('click', () => {
      const wrap = option.closest('.stream-quality-wrap');
      const picker = wrap.querySelector('.stream-quality-picker');
      picker.dataset.variantId = option.dataset.variantId;
      picker.textContent = option.dataset.shortLabel;
      wrap.classList.remove('open'); wrap.closest('.stream-card')?.classList.remove('quality-open');
    });
  });
  container.querySelectorAll('.stream-card').forEach(card => {
    const video = card.querySelector('.stream-preview');
    if (!video) return;
    const requestPreview = (force = false) => chrome.runtime.sendMessage({
      type: 'REQUEST_STREAM_PREVIEW', streamUrl: video.dataset.streamUrl, force
    }, () => {});
    card.addEventListener('mouseenter', () => {
      // This is VDown's interaction: show the poster at rest, create the
      // short local preview only when the user hovers a media card, then play.
      if (video.src) video.play().catch(() => {});
      else if (video.dataset.needsPreview === 'true') requestPreview();
    });
    card.addEventListener('mouseleave', () => { video.pause(); video.currentTime = 0; });
    // The generated preview may finish while the pointer is already over the
    // card. Start it in that case without requiring the user to move away and
    // hover a second time.
    video.addEventListener('loadeddata', () => { if (card.matches(':hover')) video.play().catch(() => {}); });
  });
  container.querySelectorAll('.stream-preview').forEach(video => {
    if (video.dataset.previewFile) {
      loadStoredStreamPreview(video);
    }
  });
  syncStreamCardsFromQueue();
}

function updateStreamCardProgress(streamUrl, progress) {
  const card = [...document.querySelectorAll('.stream-card')]
    .find(item => item.dataset.streamUrl === streamUrl);
  const bar = card?.querySelector('.stream-progress-bar');
  if (!bar) return;

  const percent = progress.percent?.is_known
    ? Math.round(progress.percent.value)
    : progress.total
      ? Math.round((Number(progress.completed || 0) * 100) / Number(progress.total))
      : null;
  bar.style.display = 'block';
  if (Number.isFinite(percent)) {
    bar.querySelector('.stream-progress-fill').style.width =
      `${Math.max(0, Math.min(100, percent))}%`;
  }
  const label = bar.querySelector('.stream-progress-text');
  if (label) {
    label.textContent = progress.total
      ? `${progress.completed || 0}/${progress.total} segments`
      : progress.phase === 'complete'
        ? 'Saving to Downloads…'
        : progress.status === 'finalizing'
          ? 'Finalizing…'
          : 'Downloading stream…';
  }
}

function syncStreamCardsFromQueue() {
  for (const card of document.querySelectorAll('.stream-card')) {
    const job = state.offlineQueue
      .filter(item => item.source === 'stream' && item.url === card.dataset.streamUrl)
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0];
    if (!job) continue;

    const bar = card.querySelector('.stream-progress-bar');
    const fill = bar?.querySelector('.stream-progress-fill');
    const label = bar?.querySelector('.stream-progress-text');
    const downloadButton = card.querySelector('.stream-download');
    const abortButton = card.querySelector('.stream-abort');
    const active = job.status === 'downloading';
    const qualityPicker = card.querySelector('.stream-quality-picker');
    const percent = job.status === 'complete' ? 100 : Number(job.progress?.percent) || 0;

    if (bar) bar.style.display = 'block';
    if (fill) fill.style.width = `${Math.max(0, Math.min(100, percent))}%`;
    if (label) label.textContent = job.error || job.progress?.detail || job.status;
    if (downloadButton) {
      downloadButton.disabled = active || Boolean(qualityPicker?.disabled);
      downloadButton.style.opacity = active ? '0.5' : '1';
    }
    if (abortButton) {
      abortButton.style.display = active ? 'block' : 'none';
      abortButton.dataset.jobId = active ? job.id : '';
    }
  }
}

async function loadStoredStreamPreview(video) {
  try {
    const root = await navigator.storage.getDirectory();
    const handle = await root.getFileHandle(video.dataset.previewFile);
    const file = await handle.getFile();
    const url = URL.createObjectURL(file);
    if (!video.isConnected) { URL.revokeObjectURL(url); return false; }
    previewObjectUrls.add(url);
    video.src = url;
    return true;
  } catch {
    // Extension storage may have been cleared while stream metadata survived.
    // Let the next hover rebuild the VDown preview instead of leaving a dead
    // filename that can never play.
    video.dataset.previewFile = '';
    video.dataset.needsPreview = 'true';
    return false;
  }
}

function streamVariantLabel(variant, stream) {
  let resolution = variant.height ? `${variant.height}p` : (stream.quality || 'Source');
  if (variant.height === 2160) resolution += ' (4K)';
  const bitrate = variant.bitrate ? ` · ${(variant.bitrate / 1000000).toFixed(variant.bitrate >= 10000000 ? 0 : 1)} Mbps` : '';
  return resolution + bitrate;
}

function streamQualityShort(variant, stream) {
  if (variant.audioOnly) return 'Audio only';
  let quality = variant.height ? `${variant.height}p` : (stream.quality || 'Source');
  if (variant.height === 2160) quality += ' (4K)';
  return quality;
}

function streamQualityOption(variant, stream) {
  const quality = streamQualityShort(variant, stream);
  const bitrate = variant.bitrate ? ` · ${(variant.bitrate / 1000000).toFixed(variant.bitrate >= 10000000 ? 0 : 1)} Mbps` : '';
  const size = variant.size ? ` · ${fmtSize(variant.size)}` : '';
  return quality + bitrate + size;
}

function streamCard(stream, index) {
  const waitingForVariants = ['HLS', 'DASH'].includes(stream.type) && stream.parsing;
  const variants = Array.isArray(stream.variants) ? stream.variants : [];
  const hasVariants = variants.length > 0;
  const displayVariants = hasVariants ? variants : [{ id: '', width: 0, height: 0, bitrate: 0 }];
  // Match VDown: every media type uses a short local OPFS preview generated by
  // the worker. A popup video must not rely on a cross-origin media URL.
  const preview = stream.previewUrl || '';
  const poster = stream.thumbnailUrl || '';
  // VDown permits another hover to retry a transient worker/network failure.
  const needsPreview = !stream.previewFile;
  const previewHtml = `<video class="stream-preview" muted loop playsinline preload="metadata" ${preview ? `src="${escHtml(preview)}"` : ''} ${poster ? `poster="${escHtml(poster)}"` : ''} data-preview-file="${escHtml(stream.previewFile || '')}" data-needs-preview="${needsPreview ? 'true' : 'false'}" data-stream-url="${escHtml(stream.url)}"></video>`;
  const selectedVariant = displayVariants.find(variant => variant.id === stream.recommendedVariantId) || displayVariants[0];
  const selectedLabel = waitingForVariants ? 'Reading qualities…' : !hasVariants ? 'No downloadable formats' : streamQualityShort(selectedVariant, stream);
  const options = waitingForVariants ? '' : variants.map(variant => {
    const shortLabel = streamQualityShort(variant, stream);
    return `<button type="button" class="stream-quality-option ${variant.id === selectedVariant.id ? 'active' : ''}" data-variant-id="${escHtml(variant.id)}" data-short-label="${escHtml(shortLabel)}">${escHtml(streamQualityOption(variant, stream))}</button>`;
  }).join('');
  const rows = `<div class="stream-variant">
      <div class="stream-quality-wrap">
        <button type="button" class="stream-quality-picker" data-stream-index="${index}" data-variant-id="${escHtml(selectedVariant.id)}" aria-label="Available qualities" ${waitingForVariants || !hasVariants ? 'disabled' : ''}>${escHtml(selectedLabel)}</button>
        <div class="stream-quality-menu">${options}</div>
      </div>
      <div style="display:flex;gap:5px">
        <button class="btn btn-primary stream-download" data-url="${escHtml(stream.url)}" data-stream-index="${index}" ${waitingForVariants || !hasVariants ? 'disabled' : ''}>Download</button>
        <button class="btn btn-secondary stream-abort" data-stream-index="${index}" style="display:none" data-url="${escHtml(stream.url)}">Cancel</button>
      </div>
    </div>`;
  return `<section class="stream-card" data-stream-url="${escHtml(stream.url)}" data-stream-index="${index}">
    <div class="stream-card-head">${previewHtml}
      <div class="stream-card-info">
        <div class="stream-card-title-line">${typeBadge(stream.type)}<span class="stream-title" title="${escHtml(stream.name)}">${escHtml(stream.name)}</span></div>
        <div class="stream-variants">${rows}</div>
      </div>
    </div>
    <div class="stream-progress-bar" style="display:none;margin-top:4px">
      <div style="height:2px;background:var(--bg4);border-radius:1px;overflow:hidden">
        <div class="stream-progress-fill" style="height:2px;background:var(--accent);width:0%;transition:width 150ms linear;border-radius:1px"></div>
      </div>
      <div style="font-size:10px;color:var(--text3);margin-top:2px;text-align:right">
        <span class="stream-progress-text"></span>
      </div>
    </div>
  </section>`;
}

// ── Instagram probing ─────────────────────────────────────────────────────────
/**
 * Instagram panel — no probe required.
 *
 * The URL is already known from the active tab. The user picks their
 * content type (Reel / Carousel-Photos) via two sub-tabs and hits
 * download directly. No gallery-dl probe, no cookie auth error blocking the UI.
 *
 * Reel tab:    Download Reel | Audio Only
 * Photos tab:  Download All Slides | Download Current Slide (by number input)
 *
 * If the user needs cookies they'll see the error only when download starts,
 * not before they can even see the UI.
 */

function renderIG(url) {
  const c   = document.getElementById('ig-content');
  const type = detectIGTypeFromUrl(url);  // 'reel' | 'carousel' | 'unknown'

  // Auto-select the right tab based on URL
  const defaultTab = type === 'reel' ? 'reel' : 'photos';

  const audioFmtOpts = ['mp3','aac','m4a','opus','flac','wav']
    .map(f => `<option value="${f}">${f.toUpperCase()}</option>`).join('');

  c.innerHTML = `
    <div class="ig-type-bar">
      <button class="ig-type-tab ${defaultTab === 'reel' ? 'active' : ''}" data-igtab="reel">
        🎬 Reel / Video
      </button>
      <button class="ig-type-tab ${defaultTab === 'photos' ? 'active' : ''}" data-igtab="photos">
        📷 Photos / Carousel
      </button>
    </div>

    <!-- Reel tab -->
    <div class="ig-tab-panel" id="ig-panel-reel" style="display:${defaultTab === 'reel' ? 'block' : 'none'}">
      <div class="ig-section-label">Download reel or video post</div>
      <div class="select-row" style="margin-top:6px">
        <label>Audio fmt</label>
        <select id="ig-reel-audio-fmt">${audioFmtOpts}</select>
      </div>
      <div class="actions" style="margin-top:8px">
        <button class="btn btn-primary" id="ig-dl-reel">
          ${icon('video')} <span class="btn-label">Download Reel</span>
        </button>
        <button class="btn btn-secondary" id="ig-dl-reel-audio">
          ${icon('audio')} <span class="btn-label">Audio Only</span
        </button>
      </div>
    </div>

    <!-- Photos / Carousel tab -->
    <div class="ig-tab-panel" id="ig-panel-photos" style="display:${defaultTab === 'photos' ? 'block' : 'none'}">
      <div class="ig-section-label">Download photo post or carousel slides</div>
      <div class="ig-slide-row">
        <label class="ig-slide-label">Slide number</label>
        <div class="ig-slide-input-wrap">
          <button class="ig-slide-btn" id="ig-slide-dec">−</button>
          <input type="number" id="ig-slide-num" value="1" min="1" max="20" class="ig-slide-num-input">
          <button class="ig-slide-btn" id="ig-slide-inc">+</button>
        </div>
        <span class="ig-slide-hint">enter slide # to download one</span>
      </div>
      <div class="actions" style="margin-top:8px">
        <button class="btn btn-primary" id="ig-dl-all">
          ${icon('slides')} <span class="btn-label">Download All Slides</span>
        </button>
        <button class="btn btn-secondary" id="ig-dl-slide">
          ${icon('photo')} <span class="btn-label">Download Slide #<span id="ig-slide-preview">1</span></span>
        </button>
      </div>
    </div>

    <div class="ig-url-display" title="${url}">${url.replace('https://www.instagram.com/', 'instagram.com/')}</div>
  `;

  // Tab switching
  c.querySelectorAll('.ig-type-tab').forEach(tab => {
    tab.addEventListener('click', () => {
      c.querySelectorAll('.ig-type-tab').forEach(t => t.classList.remove('active'));
      tab.classList.add('active');
      ['reel', 'photos'].forEach(name => {
        const p = document.getElementById(`ig-panel-${name}`);
        if (p) p.style.display = tab.dataset.igtab === name ? 'block' : 'none';
      });
    });
  });

  // Slide number controls
  const slideInput   = document.getElementById('ig-slide-num');
  const slidePreview = document.getElementById('ig-slide-preview');
  const updatePreview = () => { if (slidePreview) slidePreview.textContent = slideInput?.value || '1'; };

  document.getElementById('ig-slide-dec')?.addEventListener('click', () => {
    const v = Math.max(1, parseInt(slideInput.value || 1) - 1);
    slideInput.value = v; updatePreview();
  });
  document.getElementById('ig-slide-inc')?.addEventListener('click', () => {
    const v = Math.min(20, parseInt(slideInput.value || 1) + 1);
    slideInput.value = v; updatePreview();
  });
  slideInput?.addEventListener('input', updatePreview);

  // Reel downloads
  document.getElementById('ig-dl-reel')?.addEventListener('click', async () => {
    const { title, options } = await getInstagramReelQueueTitle(url);
    startDownload({ url, action: 'download_reel', platform: 'instagram',
      title, options });
  });
  document.getElementById('ig-dl-reel-audio')?.addEventListener('click', async () => {
    const fmt = document.getElementById('ig-reel-audio-fmt')?.value || 'mp3';
    const { title, options } = await getInstagramReelQueueTitle(url);
    startDownload({ url, action: 'download_reel_audio', platform: 'instagram',
      title: `${title} Audio`, options: { ...options, format: fmt } });
  });

  // Photo / carousel downloads
  document.getElementById('ig-dl-all')?.addEventListener('click', () => {
    // Extract a readable name from the URL path (e.g. "CxYzAbc1234" from /p/CxYzAbc1234/)
    const postId = url.match(/\/(p|reel|tv)\/([A-Za-z0-9_-]+)/)?.[2] || 'Carousel';
    startDownload({ url, action: 'download_all_slides', platform: 'instagram',
      title: `Carousel_${postId}`, options: {} });
    });
    document.getElementById('ig-dl-slide')?.addEventListener('click', () => {
      const slideNum = Math.max(1, parseInt(document.getElementById('ig-slide-num')?.value || 1));
      const slideObj = { index: slideNum - 1 };
      const postId = url.match(/\/(p|reel|tv)\/([A-Za-z0-9_-]+)/)?.[2] || 'Carousel';
      startDownload({ url, action: 'download_slide', platform: 'instagram',
      title: `Slide_${slideNum}_${postId}`, options: { slide: slideObj, slideIndex: slideNum - 1 } });
  });
}

function detectIGTypeFromUrl(url) {
  if (/\/reel\/|\/reels\//i.test(url)) return 'reel';
  if (/\/p\//i.test(url)) return 'carousel';
  if (/\/stories\//i.test(url)) return 'reel';
  if (/\/tv\//i.test(url)) return 'reel';
  return 'unknown';
}

async function getInstagramPageIdentity(url) {
  if (!state.currentTabId || !chrome.scripting?.executeScript) return {};

  try {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId: state.currentTabId },
      args: [url],
      func: targetUrl => {
        const target = new URL(targetUrl);
        const current = new URL(location.href);
        if (!(current.hostname === 'instagram.com' || current.hostname.endsWith('.instagram.com')) ||
            target.pathname.replace(/\/+$/, '') !== current.pathname.replace(/\/+$/, '')) {
          return '';
        }

        const candidates = [
          document.querySelector('meta[property="og:title"]')?.content,
          document.title
        ].filter(Boolean);

        for (const candidate of candidates) {
          const namedPage = candidate.match(/^\s*(.+?)\s*\(@?([A-Za-z0-9._]{1,30})\)\s*[·•]\s*Instagram/i);
          if (namedPage) {
            return { displayName: namedPage[1].trim(), username: namedPage[2] };
          }
          const handle = candidate.match(/^\s*@?([A-Za-z0-9._]{1,30})\s+(?:on Instagram|[·•]\s*Instagram)\b/i);
          if (handle) return { displayName: '', username: handle[1] };
        }

        const reserved = new Set([
          'about', 'accounts', 'direct', 'explore', 'legal', 'p', 'privacy',
          'reel', 'reels', 'stories', 'terms', 'tv'
        ]);
        for (const anchor of document.querySelectorAll('a[href]')) {
          const parts = new URL(anchor.href).pathname.split('/').filter(Boolean);
          if (parts.length === 1 &&
              /^[A-Za-z0-9._]{1,30}$/.test(parts[0]) &&
              !reserved.has(parts[0].toLowerCase())) {
            const displayName = anchor.textContent?.trim() || '';
            return {
              displayName: displayName.toLowerCase() === parts[0].toLowerCase() ? '' : displayName,
              username: parts[0]
            };
          }
        }

        return {};
      }
    });
    return result?.result || {};
  } catch (error) {
    console.warn('Could not read the Instagram page username.', error);
    return {};
  }
}

async function getInstagramReelQueueTitle(url) {
  let identity = await getInstagramPageIdentity(url);
  if (!identity.username || !identity.displayName) {
    try {
      const metadata = await api('POST', '/probe/deep', { url, tabId: state.currentTabId });
      identity = {
        username: identity.username || String(metadata.uploaderId || metadata.channelId || metadata.uploader || '').trim().replace(/^@/, ''),
        displayName: identity.displayName || String(metadata.uploader || metadata.channel || '').trim()
      };
    } catch (error) {
      console.warn('Could not resolve Instagram reel uploader; using the default queue title.', error);
    }
  }

  const username = String(identity.username || '').trim();
  const displayName = String(identity.displayName || '').trim();
  const title = displayName || username || 'IG Reel';
  return {
    title,
    options: {
      ...(username ? { instagramUsername: username } : {}),
      ...(displayName ? { instagramDisplayName: displayName } : {})
    }
  };
}

// Legacy stub — no longer used but kept to avoid reference errors
async function refreshIGSlideState() {}

// ── Generic probing ───────────────────────────────────────────────────────────
async function probeGeneric(url) {
  const requestId = ++genericProbeRequestId;
  state.currentUrl = url;
  document.getElementById('gen-loading').style.display = 'block';
  document.getElementById('gen-content').innerHTML = '';

  if (!url || !/^https?:\/\//.test(url)) {
    document.getElementById('gen-loading').style.display = 'none';
    document.getElementById('gen-content').innerHTML =
      `<div class="empty">${icon('link', 32)}<p>Open a page with media to detect it</p></div>`;
    return;
  }

  if (getSizeMode() === 'N') {
    document.getElementById('gen-loading').style.display = 'none';
    renderGenericNoSizes(url);
    return;
  }

  try {
    const probe = await api('POST', '/probe/deep', { url, tabId: state.currentTabId });
    if (requestId !== genericProbeRequestId) return;
    state.genProbe = probe;
    document.getElementById('gen-loading').style.display = 'none';
    renderGenericFull(probe, url);
  } catch (e) {
    if (requestId !== genericProbeRequestId) return;
    document.getElementById('gen-loading').style.display = 'none';
    document.getElementById('gen-content').innerHTML =
      `<div class="empty"><p style="color:var(--text3)">No downloadable media found on this page.</p></div>`;
  }
}

function renderGenericNoSizes(url) {
  const c = document.getElementById('gen-content');
  let hostname = 'Media';
  try { hostname = new URL(url).hostname; } catch {}

  c.innerHTML = `
    <div class="media-card">
      <div class="media-card-inner">
        <div class="thumb-wrap">${icon('video', 28)}</div>
        <div class="media-meta">
          <div class="media-title">${escHtml(hostname)}</div>
          <div class="media-sub"><span class="pill blue">Size lookup off</span></div>
        </div>
      </div>
    </div>
    <div id="gen-actions">
      ${renderSizeModeControl()}
      <div class="yt-quality-label">Choose a quality cap; the downloader will select an available format.</div>
      <div class="yt-quality-list">
        ${[2160, 1440, 1080, 720, 480, 360].map(height => `
          <button class="yt-quality-row" data-gen-quality="${height}">
            <span class="yt-q-label">${height}p or lower</span><span class="yt-q-size">—</span>
          </button>`).join('')}
      </div>
      <div class="yt-quality-label" style="margin-top:8px">Audio only</div>
      <div class="yt-quality-list">
        ${['mp3', 'm4a', 'aac', 'opus', 'flac', 'wav', 'ogg'].map(format => `
          <button class="yt-quality-row" data-gen-audiofmt="${format}">
            <span class="yt-q-label">${format.toUpperCase()}</span><span class="yt-q-size">—</span>
          </button>`).join('')}
      </div>
    </div>`;

  wireSizeModeControl();
  c.querySelectorAll('[data-gen-quality]').forEach(btn => {
    btn.addEventListener('click', () => startDownload({
      url,
      action: 'download_video',
      platform: 'generic',
      title: hostname,
      options: { quality: btn.dataset.genQuality }
    }));
  });
  c.querySelectorAll('[data-gen-audiofmt]').forEach(btn => {
    btn.addEventListener('click', () => startDownload({
      url,
      action: 'download_video',
      platform: 'generic',
      title: hostname,
      options: { audioOnly: true, format: btn.dataset.genAudiofmt }
    }));
  });
}

function applyAverageModeToGenericProbe(probe) {
  const duration = Number(probe.duration);
  const averageVideoKbps = { 144: 150, 240: 350, 360: 650, 480: 1200, 720: 2300, 1080: 5000, 1440: 9000, 2160: 18000 };
  const averageAudioKbps = { mp3: 192, m4a: 128, aac: 160, opus: 160, flac: 900, wav: 1411, ogg: 160 };
  const audioFormats = (probe.audioFormats || []).map(format => ({
    ...format,
    size: duration > 0
      ? Math.round(duration * 125 * (averageAudioKbps[format.fmt] || format.bitrate || 160))
      : null,
    sizeIsEstimate: true
  }));
  const formats = (probe.formats || []).map(format => {
    const videoKbps = averageVideoKbps[format.height] || averageVideoKbps[1080];
    return {
      ...format,
      size: duration > 0 ? Math.round(duration * 125 * videoKbps) : null,
      sizeIsEstimate: true
    };
  });
  return { ...probe, formats, audioFormats };
}

function renderGenericFull(probe, url) {
  const c = document.getElementById('gen-content');
  if (probe.error) {
    c.innerHTML = `<div class="empty"><p style="color:var(--text3)">Could not extract media from this page.</p><p style="color:var(--text3);font-size:11px">${probe.error}</p></div>`;
    return;
  }

  const displayProbe = getSizeMode() === 'A' ? applyAverageModeToGenericProbe(probe) : probe;
  const protocolLabel = {
    hls: 'HLS Stream (m3u8)',
    dash: 'DASH Stream',
    hds: 'HDS Stream (f4m)',
    smoothstreaming: 'Smooth Streaming (ISM)',
    direct: 'Direct File',
    page: 'Web Page'
  }[probe.protocol] || '';
  const formats = displayProbe.formats || [];
  const audioFormats = displayProbe.audioFormats || [];

  c.innerHTML = `
    <div class="media-card">
      <div class="media-card-inner">
        <div class="thumb-wrap">${probe.thumbnail ? `<img src="${probe.thumbnail}" alt="">` : icon('video', 28)}</div>
        <div class="media-meta">
          <div class="media-title">${probe.title || new URL(url).hostname}</div>
          <div class="media-sub">
            <span class="pill">${new URL(url).hostname}</span>
            ${protocolLabel ? `<span class="pill blue">${protocolLabel}</span>` : ''}
            ${probe.duration ? `<span class="pill">${fmtDuration(probe.duration)}</span>` : ''}
          </div>
        </div>
      </div>
    </div>
    <div id="gen-actions">
      ${renderSizeModeControl()}
      ${formats.length ? renderGenericQualityList(formats) : `
        <div class="actions">
          <button class="btn btn-primary" id="gen-dl-video">${icon('video')} <span class="btn-label">Download Video</span></button>
          <button class="btn btn-secondary" id="gen-dl-audio">${icon('audio')} <span class="btn-label">Audio Only</span></button>
        </div>`}
      ${formats.length && audioFormats.length ? renderGenericAudioList(audioFormats) : ''}
    </div>`;

  wireSizeModeControl();
  const vBtn = document.getElementById('gen-dl-video');
  const aBtn = document.getElementById('gen-dl-audio');
  if (vBtn) vBtn.onclick = () => startDownload({ url, action: 'download_video', platform: 'generic', title: probe.title });
  if (aBtn) aBtn.onclick = () => startDownload({ url, action: 'download_video', platform: 'generic', title: probe.title, options: { audioOnly: true } });

  document.querySelectorAll('[data-gen-quality]').forEach(btn => {
    btn.addEventListener('click', () => {
      startDownload({
        url, action: 'download_video', platform: 'generic', title: probe.title,
        options: { quality: btn.dataset.genQuality, formatId: btn.dataset.formatId || undefined }
      });
    });
  });
  document.querySelectorAll('[data-gen-audiofmt]').forEach(btn => {
    btn.addEventListener('click', () => {
      startDownload({
        url, action: 'download_video', platform: 'generic', title: probe.title,
        options: { audioOnly: true, format: btn.dataset.genAudiofmt }
      });
    });
  });
}

function renderGenericQualityList(formats) {
  return `
    <div class="yt-quality-label">Select quality:</div>
    <div class="yt-quality-list">
      ${formats.map((f, i) => `
        <button class="yt-quality-row" data-gen-quality="${f.height || 'best'}" data-format-id="${f.format_id || ''}">
          <span class="yt-q-idx">[${i}]</span>
          <span class="yt-q-label">${f.label}</span>
          <span class="yt-q-size">${sizeText(f.size, f.sizeIsEstimate)}</span>
        </button>`).join('')}
    </div>`;
}

function renderGenericAudioList(audioFormats) {
  return `
    <div class="yt-quality-label" style="margin-top:8px">Audio only:</div>
    <div class="yt-quality-list">
      ${audioFormats.map(f => `
        <button class="yt-quality-row${f.star ? ' yt-q-star' : ''}" data-gen-audiofmt="${f.fmt}">
          <span class="yt-q-label">${f.label}${f.star ? ' ⭐' : ''}</span>
          <span class="yt-q-size">${sizeText(f.size, f.sizeIsEstimate)}</span>
        </button>`).join('')}
    </div>`;
}

// ── URL input mode ────────────────────────────────────────────────────────────
function initURLInputMode() {
  const setupPanel = (panelId, inputId, goId, probeFn) => {
    const go = document.getElementById(goId);
    const input = document.getElementById(inputId);
    if (!go || !input) return;
    go.addEventListener('click', () => {
      const url = input.value.trim();
      if (url) probeFn(url);
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { const url = input.value.trim(); if (url) probeFn(url); }
    });
  };

  setupPanel('youtube', 'yt-url-input', 'yt-url-go', (u) => probeYT(u));
  setupPanel('instagram', 'ig-url-input', 'ig-url-go', (u) => renderIG(u));
  setupPanel('generic', 'gen-url-input', 'gen-url-go', (u) => probeGeneric(u));
}

function applyURLInputMode(enabled) {
  ['yt-url-input-wrap', 'ig-url-input-wrap', 'gen-url-input-wrap'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.style.display = enabled ? 'flex' : 'none';
  });
}

// ── Download ──────────────────────────────────────────────────────────────────
async function startDownload({ url, action, platform, title, options = {}, priority = 0 }) {
  if (!state.serverOnline) { toast('Server offline', 'error'); return; }
  try {
    const result = await api('POST', '/download/start', { url, action, platform, title, options, priority });
    state.downloadIds[url] = result.id;
    toast('Added to queue');
    switchTab('queue');
    loadQueue();
  } catch (e) {
    toast('Failed to queue: ' + e.message, 'error');
  }
}

// ── Queue rendering ───────────────────────────────────────────────────────────
async function loadQueue() {
  // Render cached session data synchronously. This makes Queue usable even
  // while the background worker or optional local server is waking up.
  mergeQueues();
  renderQueue();
  updateQueueBadge();
  const offline = await new Promise(resolve => chrome.runtime.sendMessage({ type: 'GET_OFFLINE_STREAM_QUEUE' }, response => resolve(response?.queue || state.offlineQueue || [])));
  state.offlineQueue = offline;
  mergeQueues();
  renderQueue();
  updateQueueBadge();
  syncStreamCardsFromQueue();
  // Do not block the Stream queue on a stopped local server. Server items are
  // merged in later if that optional connection responds.
  try {
    state.serverQueue = await api('GET', '/queue');
    mergeQueues();
    renderQueue();
    updateQueueBadge();
  } catch { state.serverQueue = []; }
}

function mergeQueues() {
  state.queue = [...(state.offlineQueue || []), ...(state.serverQueue || [])].sort((a, b) => (b.createdAt || b.addedAt || 0) - (a.createdAt || a.addedAt || 0));
}

async function hydrateOfflineQueue() {
  try {
    const cached = await chrome.storage.session.get('grabit_offline_stream_queue_v1');
    state.offlineQueue = cached.grabit_offline_stream_queue_v1 || [];
    mergeQueues();
    syncStreamCardsFromQueue();
    if (state.activeTab === 'queue') { renderQueue(); updateQueueBadge(); }
  } catch {}
}

function updateQueueBadge() {
  const active = state.queue.filter(i =>
    i.status === 'queued' || i.status === 'retry_wait' || i.status === 'downloading'
  ).length;
  const badge = document.getElementById('queue-count');
  badge.textContent = active;
  badge.style.display = active > 0 ? 'inline-flex' : 'none';
}

function updateQueueItemProgress(id, progress) {
  const bar = document.querySelector(`[data-qid="${id}"] .progress-bar`);
  const meta = document.querySelector(`[data-qid="${id}"] .qi-speed`);
  const percent = document.querySelector(`[data-qid="${id}"] .qi-percent`);
  if (bar && progress) {
    bar.style.width = `${progress.percent || 0}%`;
  }
  if (meta && progress) {
    meta.textContent = [progress.speed, progress.eta ? `ETA ${progress.eta}` : ''].filter(Boolean).join(' · ');
  }
  if (percent && progress) {
    percent.textContent = `${progress.percent || 0}%`;
  }
}

function updateQueuePlaylistCount(id, downloaded, total) {
  const count = document.querySelector(`[data-qid="${id}"] .qi-download-count`);
  if (!count) return;

  const queueItem = state.queue.find(item => item.id === id);
  const knownTotal = Number(total ?? queueItem?.options?.playlistTotal);
  const hasTotal = Number.isFinite(knownTotal) && knownTotal > 0;
  const completed = Math.max(0, Number(downloaded) || 0);
  const label = queueItem?.action?.includes('audio') ? 'tracks' : 'videos';
  count.textContent = `${hasTotal ? Math.min(completed, knownTotal) : completed} / ${hasTotal ? knownTotal : '?'} ${label}`;
}

function isSingleMediaDownload(item) {
  if (item.platform === 'youtube') return !item.action?.startsWith('download_playlist');
  if (item.platform === 'generic') return true;
  if (item.platform !== 'instagram') return false;
  return [
    'download_reel', 'download_story', 'download_reel_audio', 'download_story_audio',
    'download_video', 'download_audio', 'download_photo', 'download_slide',
    'download_slide_audio', 'download_current_slide', 'download_selected_slide'
  ].includes(item.action);
}

function renderDownloadCount(item) {
  const isPlaylist = item.platform === 'youtube' && item.action?.startsWith('download_playlist');
  if (isPlaylist) {
    const rawTotal = Number(item.options?.playlistTotal);
    const hasTotal = Number.isFinite(rawTotal) && rawTotal > 0;
    const downloaded = Math.max(0, Number(item.options?.playlistDownloaded) || 0);
    const label = item.action.includes('audio') ? 'tracks' : 'videos';
    return `${hasTotal ? Math.min(downloaded, rawTotal) : downloaded} / ${hasTotal ? rawTotal : '?'} ${label}`;
  }

  return isSingleMediaDownload(item) ? '1 / 1' : '';
}

function escapeQueueTitle(value) {
  return String(value).replace(/[&<>"']/g, character => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[character]);
}

function renderQueue() {
  const list = document.getElementById('queue-list');
  if (!list) return;

  const items = state.queue;
  if (items.length === 0) {
    list.innerHTML = `<div class="empty">${icon('download', 36)}<p>No downloads yet</p></div>`;
    return;
  }

  list.innerHTML = items.map(item => {
    const statusClass = item.status;
    const pct = item.progress?.percent || 0;
    const isActive = item.status === 'queued' || item.status === 'retry_wait' || item.status === 'downloading';
    const isDone = item.status === 'complete';
    const isFailed = item.status === 'failed';
    const hasOutput = Boolean(item.file && (
      isDone || (isFailed && item.completedVideos?.length)
    ));
    const countText = renderDownloadCount(item);
    const downloadCount = countText
      ? `<span class="qi-download-count">${countText}</span>`
      : '';
    const title = escapeQueueTitle(item.title || item.url);

    return `<div class="queue-item" data-qid="${item.id}">
      <div class="qi-header">
        <div class="qi-title" title="${title}">${title}${downloadCount}</div>
        <div class="qi-status ${statusClass}">${
          isActive ? `<div class="spinner" style="width:12px;height:12px;border-width:1.5px"></div>` : ''
        } ${item.status}</div>
      </div>
      <div class="progress-bar-wrap">
        <div class="progress-bar ${isDone ? 'complete' : ''}" style="width:${isDone ? 100 : pct}%"></div>
      </div>
      <div class="qi-meta">
        <span class="qi-speed">${item.progress?.detail || [item.progress?.speed, item.progress?.eta ? `ETA ${item.progress.eta}` : ''].filter(Boolean).join(' · ')}</span>
        <span class="qi-percent">${item.progress?.percent || 0}%</span>
      </div>
      ${item.error ? `<div style="font-size:11px;color:var(--red);margin-top:4px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${escHtml(item.error)}">${escHtml(item.error)}</div>` : ''}
      ${item.warning ? `<div style="font-size:11px;color:var(--yellow);margin-top:4px" title="${escHtml(item.warning)}">${escHtml(item.warning)}</div>` : ''}
      ${(item.options?.failedVideos || []).map(video => `<div style="font-size:10px;color:var(--red);margin-top:3px" title="${escHtml(video.error || '')}">${escHtml(video.position)}. ${escHtml(video.title || 'Video')}: ${escHtml(video.error || 'Failed')}</div>`).join('')}
      <div class="qi-actions">
        ${isFailed || item.status === 'cancelled' ? `<button class="qi-btn success" data-qaction="retry" data-id="${item.id}">${icon('retry', 12)} Retry</button>` : ''}
        ${hasOutput ? `<button class="qi-btn" data-qaction="open-file" data-id="${item.id}" data-file="${escHtml(item.file)}">Open File</button>` : ''}
        ${hasOutput && item.folder ? `<button class="qi-btn" data-qaction="open-folder" data-id="${item.id}" data-folder="${escHtml(item.folder)}">Open Folder</button>` : ''}
        ${hasOutput && !item.folder ? `<button class="qi-btn" data-qaction="open-folder" data-id="${item.id}" data-file="${escHtml(item.file)}">Open Folder</button>` : ''}
        ${!isDone && !isFailed && item.status !== 'cancelled' ? `<button class="qi-btn danger" data-qaction="cancel" data-id="${item.id}">${icon('x', 11)} Cancel</button>` : ''}
        ${isDone || isFailed || item.status === 'cancelled' ? `<button class="qi-btn danger" data-qaction="remove" data-id="${item.id}">${icon('x', 11)}</button>` : ''}
      </div>
    </div>`;
  }).join('');

  // Wire queue actions
  list.querySelectorAll('[data-qaction]').forEach(btn => {
    btn.addEventListener('click', async () => {
      try {
        const action = btn.dataset.qaction;
        const id = btn.dataset.id;
        const item = state.queue.find(entry => entry.id === id);
        if (item?.source === 'stream') {
          if (action === 'cancel' || action === 'remove' || action === 'retry') {
            await new Promise(resolve => chrome.runtime.sendMessage({ type: 'OFFLINE_STREAM_QUEUE_ACTION', action, id }, resolve));
          }
          if (action === 'open-file' || action === 'open-folder') {
            if (!item.browserDownloadId) throw new Error('This stream file is no longer available in Chrome downloads.');
            // `downloads.open()` requires a real user gesture. Calling it in the
            // popup click handler preserves that gesture; routing it through the
            // service worker does not on every Chromium build.
            if (action === 'open-file') await chrome.downloads.open(item.browserDownloadId);
            else await chrome.downloads.show(item.browserDownloadId);
          }
        } else {
          if (action === 'cancel') { await api('POST', `/queue/${id}/cancel`); }
          if (action === 'retry') { await api('POST', `/queue/${id}/retry`); }
          if (action === 'remove') { await api('DELETE', `/queue/${id}`); }
        }
        if (item?.source !== 'stream' && action === 'open-file') { await api('POST', '/download/open-file', { filePath: btn.dataset.file }); }
        if (item?.source !== 'stream' && action === 'open-folder') { await api('POST', '/download/open-folder', { folderPath: btn.dataset.folder, filePath: btn.dataset.file }); }
        await loadQueue();
      } catch (error) {
        toast(`Action failed: ${error?.message || String(error)}`, 'error');
      }
    });
  });

  // Clear completed
  document.getElementById('clear-completed-btn').onclick = async () => {
    await Promise.all([
      api('POST', '/queue/clear-completed').catch(() => {}),
      new Promise(resolve => chrome.runtime.sendMessage({ type: 'OFFLINE_STREAM_QUEUE_ACTION', action: 'clear-completed' }, resolve))
    ]);
    loadQueue();
  };
}

// ── History rendering ─────────────────────────────────────────────────────────
async function loadHistory() {
  try {
    const q = document.getElementById('hist-search')?.value || '';
    state.history = await api('GET', `/history${q ? `?q=${encodeURIComponent(q)}` : ''}`);
    renderHistory();
  } catch {}
}

function renderHistory() {
  const list = document.getElementById('history-list');
  if (!list) return;

  if (state.history.length === 0) {
    list.innerHTML = `<div class="empty">${icon('history', 36)}<p>No downloads yet</p></div>`;
    return;
  }

  list.innerHTML = state.history.slice(0, 80).map(item => {
    const typeIcon = item.platform === 'youtube' ? icon('video', 14) :
                     item.platform === 'instagram' ? icon('photo', 14) : icon('file', 14);
    return `<div class="hist-item">
      <div class="hist-icon">${typeIcon}</div>
      <div class="hist-body">
        <div class="hist-title" title="${item.title || item.url}">${item.title || item.url}</div>
        <div class="hist-meta">
          <span class="pill ${item.platform === 'youtube' ? 'yt' : item.platform === 'instagram' ? 'ig' : ''}" style="padding:1px 4px">${item.platform}</span>
          <span>${timeAgo(item.downloadedAt || item.addedAt)}</span>
          ${item.size ? `<span>${fmtSize(item.size)}</span>` : ''}
          ${item.verified === true ? `<span class="verified-badge">${icon('check', 11)} ok</span>` :
            item.verified === false ? `<span class="failed-badge">verify failed</span>` : ''}
        </div>
      </div>
      <div class="hist-actions">
        ${item.file ? `<button class="hist-btn" data-haction="open-file" data-file="${item.file}" title="Open file">▶</button>` : ''}
        <button class="hist-btn" data-haction="redownload" data-id="${item.id}" title="Re-download">↩</button>
        <button class="hist-btn" data-haction="copy-url" data-url="${item.url}" title="Copy URL">${icon('link', 11)}</button>
        <button class="hist-btn" data-haction="delete" data-id="${item.id}" title="Remove">×</button>
      </div>
    </div>`;
  }).join('');

  list.querySelectorAll('[data-haction]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const action = btn.dataset.haction;
      if (action === 'open-file') await api('POST', '/download/open-file', { filePath: btn.dataset.file });
      if (action === 'redownload') { await api('POST', `/history/${btn.dataset.id}/redownload`); switchTab('queue'); loadQueue(); }
      if (action === 'copy-url') { await navigator.clipboard.writeText(btn.dataset.url); toast('URL copied'); }
      if (action === 'delete') { await api('DELETE', `/history/${btn.dataset.id}`); loadHistory(); }
    });
  });

  document.getElementById('clear-hist-btn').onclick = async () => {
    if (!confirm('Clear all history?')) return;
    await api('DELETE', '/history/all');
    loadHistory();
  };

  document.getElementById('hist-search').addEventListener('input', () => {
    clearTimeout(document.getElementById('hist-search')._timer);
    document.getElementById('hist-search')._timer = setTimeout(loadHistory, 200);
  });
}

// ── Settings ──────────────────────────────────────────────────────────────────
async function loadSettings() {
  try {
    state.settings = await api('GET', '/settings');
    renderSettings();
  } catch {}
}

function renderSettings() {
  const c = document.getElementById('settings-content');
  const s = state.settings;
  const tab = state.activeSettingsTab;

  let html = '';

  if (tab === 'youtube') {
    const yt = s.youtube || {};
    html = `
      <div class="settings-section">
        <div class="settings-section-title">Download Location</div>
        <div class="folder-row">
          <div class="settings-sub">Saved automatically for future server-backed downloads.</div>
          <input class="settings-input" data-section="youtube" data-key="downloadFolder" value="${escapeQueueTitle(yt.downloadFolder || '')}">
        </div>
      </div>
      <div class="settings-section">
        <div class="settings-section-title">Quality</div>
        <div class="settings-row">
          <div class="settings-label">Default quality</div>
          <select class="settings-select" data-section="youtube" data-key="defaultQuality">
            <option value="best" ${yt.defaultQuality === 'best' ? 'selected' : ''}>Best</option>
            <option value="2160" ${yt.defaultQuality === '2160' ? 'selected' : ''}>4K</option>
            <option value="1440" ${yt.defaultQuality === '1440' ? 'selected' : ''}>1440p</option>
            <option value="1080" ${yt.defaultQuality === '1080' ? 'selected' : ''}>1080p</option>
            <option value="720" ${yt.defaultQuality === '720' ? 'selected' : ''}>720p</option>
            <option value="480" ${yt.defaultQuality === '480' ? 'selected' : ''}>480p</option>
          </select>
        </div>
        <div class="settings-row">
          <div class="settings-label">Audio format</div>
          <select class="settings-select" data-section="youtube" data-key="preferredAudioFormat">
            ${['mp3','aac','flac','wav','opus','m4a'].map(f => `<option value="${f}" ${yt.preferredAudioFormat === f ? 'selected':''}>${f.toUpperCase()}</option>`).join('')}
          </select>
        </div>
      </div>
      <div class="settings-section">
        <div class="settings-section-title">Subtitles</div>
        <div class="settings-row">
          <div class="settings-label">Embed subtitles by default</div>
          ${toggleHtml('youtube', 'embedSubtitles', yt.embedSubtitles)}
        </div>
        <div class="settings-row">
          <div class="settings-label">Subtitle language</div>
          <input class="settings-input" data-section="youtube" data-key="autoSubtitleLang" value="${yt.autoSubtitleLang || 'en'}" style="max-width:80px">
        </div>
      </div>
      <div class="settings-section">
        <div class="settings-section-title">Behaviour</div>
        <div class="settings-row">
          <div class="settings-label">Concurrent downloads</div>
          <select class="settings-select" data-section="youtube" data-key="concurrentDownloads">
            ${[1,2,3,4,5].map(n => `<option value="${n}" ${yt.concurrentDownloads == n ? 'selected':''}>${n}</option>`).join('')}
          </select>
        </div>
        <div class="settings-row">
          <div class="settings-label">Auto-retry on failure</div>
          ${toggleHtml('youtube', 'autoRetry', yt.autoRetry)}
        </div>
        <div class="settings-row">
          <div class="settings-label">Retry attempts</div>
          <select class="settings-select" data-section="youtube" data-key="retryCount">
            ${[0,1,2,3,5].map(n => `<option value="${n}" ${yt.retryCount == n ? 'selected':''}>${n}</option>`).join('')}
          </select>
        </div
        <div class="settings-row">
          <div class="settings-label">Remove SponsorBlock segments</div>
          ${toggleHtml('youtube', 'removeSponsorBlock', yt.removeSponsorBlock)}
        </div>
      </div>`;
  }

  if (tab === 'instagram') {
    const ig = s.instagram || {};
    html = `
      <div class="settings-section">
        <div class="settings-section-title">Download Location</div>
        <div class="folder-row">
          <div class="settings-sub">Saved automatically for future server-backed downloads.</div>
          <input class="settings-input" data-section="instagram" data-key="downloadFolder" value="${escapeQueueTitle(ig.downloadFolder || '')}">
        </div>
      </div>
      <div class="settings-section">
        <div class="settings-section-title">Quality & Format</div>
        <div class="settings-row">
          <div class="settings-label">Video quality</div>
          <select class="settings-select" data-section="instagram" data-key="preferredVideoQuality">
            <option value="best" ${ig.preferredVideoQuality === 'best' ? 'selected':''}>Best</option>
            <option value="1080" ${ig.preferredVideoQuality === '1080' ? 'selected':''}>1080p</option>
            <option value="720" ${ig.preferredVideoQuality === '720' ? 'selected':''}>720p</option>
          </select>
        </div>
        <div class="settings-row">
          <div class="settings-label">Audio format</div>
          <select class="settings-select" data-section="instagram" data-key="preferredAudioFormat">
            ${['mp3','aac','flac','wav'].map(f => `<option value="${f}" ${ig.preferredAudioFormat === f ? 'selected':''}>${f.toUpperCase()}</option>`).join('')}
          </select>
        </div>
        <div class="settings-row">
          <div class="settings-label">Carousel folders</div>
          ${toggleHtml('instagram', 'createCarouselFolders', ig.createCarouselFolders)}
        </div>
      </div>
            <div class="settings-section">
        <div class="settings-section-title">Behaviour</div>
        <div class="settings-row">
          <div class="settings-label">Concurrent downloads</div>
          <select class="settings-select" data-section="instagram" data-key="concurrentDownloads">
            ${[1,2,3].map(n => `<option value="${n}" ${ig.concurrentDownloads == n ? 'selected':''}>${n}</option>`).join('')}
          </select>
        </div>
        <div class="settings-row">
          <div class="settings-label">Auto-retry</div>
          ${toggleHtml('instagram', 'autoRetry', ig.autoRetry)}
        </div>
        <div class="settings-row">
          <div class="settings-label">Retry attempts</div>
          <select class="settings-select" data-section="instagram" data-key="retryCount">
            ${[0,1,2,3,5].map(n => `<option value="${n}" ${ig.retryCount == n ? 'selected':''}>${n}</option>`).join('')}
          </select>
        </div>
      </div>`;
  }

  if (tab === 'generic') {
    const gen = s.generic || {};
    html = `
      <div class="settings-section">
        <div class="settings-section-title">Download Location</div>
        <div class="folder-row">
          <div class="settings-sub">Saved automatically for future server-backed downloads.</div>
          <input class="settings-input" data-section="generic" data-key="downloadFolder" value="${escapeQueueTitle(gen.downloadFolder || '')}">
        </div>
      </div>
      <div class="settings-section">
        <div class="settings-section-title">Quality & Format</div>
        <div class="settings-row">
          <div class="settings-label">Max resolution</div>
          <select class="settings-select" data-section="generic" data-key="maxResolution">
            ${['4320','2160','1440','1080','720','480'].map(r => `<option value="${r}" ${gen.maxResolution === r ? 'selected':''}>${r}p</option>`).join('')}
          </select>
        </div>
        <div class="settings-row">
          <div class="settings-label">Video format</div>
          <select class="settings-select" data-section="generic" data-key="preferredVideoFormat">
            ${['mp4','mkv','webm'].map(f => `<option value="${f}" ${gen.preferredVideoFormat === f ? 'selected':''}>${f}</option>`).join('')}
          </select>
        </div>
        <div class="settings-row">
          <div class="settings-label">Audio format</div>
          <select class="settings-select" data-section="generic" data-key="preferredAudioFormat">
            ${['mp3','aac','flac','wav','opus'].map(f => `<option value="${f}" ${gen.preferredAudioFormat === f ? 'selected':''}>${f.toUpperCase()}</option>`).join('')}
          </select>
        </div>
      </div>
      <div class="settings-section">
        <div class="settings-section-title">Behaviour</div>
        <div class="settings-row">
          <div class="settings-label">Concurrent downloads</div>
          <select class="settings-select" data-section="generic" data-key="concurrentDownloads>
            ${[1,2,3,4].map(n => `<option value="${n}" ${gen.concurrentDownloads == n ? 'selected':''}>${n}</option>`).join('')}
          </select>
        </div>
        <div class="settings-row">
          <div class="settings-label">Auto-retry</div>
          ${toggleHtml('generic', 'autoRetry', gen.autoRetry)}
        </div>
      </div>
      <div class="settings-section">
        <div class="settings-section-title">Advanced</div>
        <input class="settings-input" data-section="generic" data-key="customArgs" value="${gen.customArgs || ''}" placeholder="Custom yt-dlp arguments">
      </div>`;
  }

  if (tab === 'app') {
    const app = s.app || {};
    const log = state.settings.logging || {};
    html = `
      <div class="settings-section">
        <div class="settings-section-title">Interface</div>
        <div class="settings-row">
          <div class="settings-label">
            URL Input Mode
            <div class="settings-sub">Show URL paste box in each tab</div>
          </div>
          ${toggleHtml('app', 'urlInputMode', app.urlInputMode)}
        </div>
        <div class="settings-row">
          <div class="settings-label">Show verification badge</div>
          ${toggleHtml('app', 'showVerificationBadge', app.showVerificationBadge)}
        </div>
        <div class="settings-row">
          <div class="settings-label">Notifications</div>
          ${toggleHtml('app', 'notificationsEnabled', app.notificationsEnabled)}
        </div>
        <div class="settings-row">
          <div class="settings-label">Open folder after download</div>
          ${toggleHtml('app', 'openFolderAfterDownload', app.openFolderAfterDownload)}
        </div>
      </div>
      <div class="settings-section">
        <div class="settings-section-title">Logging</div>
        <div class="settings-row">
          <div class="settings-label">Enable logging</div>
          <div class="settings-sub">Log detailed info to logs/ folder</div>
          ${toggleHtml('logging', 'enabled', log.enabled ?? false)}
        </div>
      </div>
      <div class="settings-section">
        <div class="settings-section-title">Cookies</div>
        <div class="settings-row">
          <div class="settings-label">Cookie Source</div>
          <div class="radio-group">
            <label class="radio-option">
              <input type="radio" name="cookieSource" value="auto" ${app.cookieSource === 'auto' || app.cookieSource === undefined ? 'checked' : ''}>
              <span>Auto-extract from browser</span>
            </label>
            <label class="radio-option">
              <input type="radio" name="cookieSource" value="file" ${app.cookieSource === 'file' ? 'checked' : ''}>
              <span>Use cookies from file</span>
            </label>
          </div>
        </div>
        <div class="settings-row" id="cookie-file-path-row" ${app.cookieSource === 'file' ? '' : 'style="display:none;"'}>
          <div class="settings-label">Cookie file path</div>
          <input class="settings-input" data-section="app" data-key="cookieFilePath" value="${app.cookieFilePath || ''}" placeholder="path to cookies.txt">
        </div>
        <div class="settings-row" id="cookie-extract-row" ${app.cookieSource === 'auto' ? '' : 'style="display:none;"'}>
          <button class="btn btn-secondary" id="extract-cookies-btn" style="width:100%;margin-top:8px">
            ${icon('retry')} <span class="btn-label">Extract Cookies Now</span>
          </button>
          <div id="cookie-extract-status" style="font-size:11px;margin-top:5px;color:var(--text2)">Ready to extract</div>
        </div>
      </div>
      <div class="settings-section">
        <div class="settings-section-title">Server</div>
        <div class="settings-row">
          <div class="settings-label">Server status</div>
          <span style="font-size:12px;color:${state.serverOnline ? 'var(--green)' : 'var(--red)'}">${state.serverOnline ? '● Online' : '● Offline'}</span>
        </div>
        <div style="font-size:11px;color:var(--text3);margin-top:4px">
          The local server starts when you open this popup and shuts down after it is idle.
        </div>
      </div>
      <div class="settings-section" style="margin-top:12px">
        <button class="btn btn-danger" id="reset-settings-btn" style="width:100%">Reset all settings to defaults</button>
      </div>`;
  }

  c.innerHTML = html;

  // Auto-save on change
  c.querySelectorAll('[data-section][data-key]').forEach(el => {
    el.addEventListener('change', async () => {
      const section = el.dataset.section;
      const key = el.dataset.key;
      const value = el.type === 'checkbox' ? el.checked : el.value;
      const patch = { [key]: value };
      try {
        state.settings = await api('PATCH', `/settings/${section}`, patch);
        if (key === 'urlInputMode') applyURLInputMode(value);
      } catch (e) {
        toast('Save failed: ' + e.message, 'error');
      }
    });
  });

  document.getElementById('reset-settings-btn')?.addEventListener('click', async () => {
    if (!confirm('Reset all settings to defaults?')) return;
    state.settings = await api('POST', '/settings/reset');
    renderSettings();
    toast('Settings reset');
  });

  // Cookie source radio button listeners
  const cookieSourceRadios = document.querySelectorAll('input[name="cookieSource"]');
  cookieSourceRadios.forEach(radio => {
    radio.addEventListener('change', () => {
      const isFileMode = radio.value === 'file';
      document.getElementById('cookie-file-path-row').style.display = isFileMode ? '' : 'none';
      document.getElementById('cookie-extract-row').style.display = !isFileMode ? '' : 'none';
    });
  });

  // Cookie extract button listener
  const extractBtn = document.getElementById('extract-cookies-btn');
  if (extractBtn) {
    extractBtn.addEventListener('click', async () => {
      extractBtn.disabled = true;
      extractBtn.innerHTML = '<span class="button-text">Extracting...</span>';
      const statusEl = document.getElementById('cookie-extract-status');
      if (statusEl) {
        statusEl.textContent = 'Extracting cookies...';
        statusEl.style.color = 'var(--text2)';
      }

      try {
        // Use the shared helper that produces a correct Netscape-format cookie file
        const cookiesTxt = await getAllCookiesForExport();

        if (!cookiesTxt) {
          throw new Error('No cookies found in this browser');
        }

        // Count data lines (skip header comments and blanks)
        const cookieCount = cookiesTxt.split('\n').filter(l => l && !l.startsWith('#')).length;

        // Send to backend for injection
        const result = await api('POST', '/cookies/inject', { cookies: cookiesTxt });

        if (result.ok) {
          // Update status
          if (statusEl) {
            statusEl.textContent = `✓ Extracted ${cookieCount} cookies`;
            statusEl.style.color = 'var(--green)';

            // Update cookie file path if server provides it
            if (result.cookieFilePath) {
              const cookieFilePathInput = document.getElementById('cookie-file-path');
              if (cookieFilePathInput) {
                cookieFilePathInput.value = result.cookieFilePath;

                // Save the updated file path to settings
                try {
                  await api('PATCH', '/settings/app', {
                    cookieFilePath: result.cookieFilePath
                  });
                } catch (e) {
                  console.warn('Could not save cookie file path:', e);
                }
              }
            }
          }
        } else {
          throw new Error(result.error || 'Failed to extract cookies');
        }
      } catch (err) {
        console.error('Cookie extract error:', err);
        if (statusEl) {
          statusEl.textContent = `✗ Extract failed: ${err.message}`;
          statusEl.style.color = 'var(--red)';
        }
      } finally {
        extractBtn.disabled = false;
        extractBtn.innerHTML = '<span class="button-text">Extract Cookies Now</span>';

        // Reset status after delay
        if (statusEl) {
          setTimeout(() => {
            statusEl.textContent = 'Ready to extract';
            statusEl.style.color = 'var(--text2)';
          }, 3000);
        }
      }
    });
  }
}

function toggleHtml(section, key, value) {
  const id = `toggle-${section}-${key}`;
  return `<label class="toggle">
    <input type="checkbox" id="${id}" data-section="${section}" data-key="${key}" ${value ? 'checked' : ''}>
    <div class="toggle-track"></div>
    <div class="toggle-thumb"></div>
  </label>`;
}

// Settings sub-tabs
function initSettingsTabs() {
  document.querySelectorAll('.settings-tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      state.activeSettingsTab = btn.dataset.stab;
      document.querySelectorAll('.settings-tab-btn').forEach(b => b.classList.toggle('active', b === btn));
      renderSettings();
    });
  });
}

// ── Init ──────────────────────────────────────────────────────────────────────
async function init() {
  // Start this before the health check; Stream downloads do not depend on the
  // local server and must be visible immediately when the popup opens offline.
  hydrateOfflineQueue();
  initTabs();
  initSettingsTabs();
  initURLInputMode();

  // Check server
  const online = await checkServer();
  if (online) {
    // Load settings first to apply URL input mode
    try {
      state.settings = await api('GET', '/settings');
      applyURLInputMode(state.settings?.app?.urlInputMode || false);
      // Initialize subtitle language state
      state.ytSubtitleLanguages = undefined;
    } catch {}

    // Detect current tab
    await detectCurrentTab();
  }
  // Always load the browser-owned Stream queue, online or offline.
  loadQueue();

  const refreshBtn = document.getElementById('streams-refresh');
  if (refreshBtn) {
    let lastClickTime = 0;
    const DOUBLE_CLICK_DELAY = 300;
    refreshBtn.addEventListener('click', e => {
      const now = Date.now();
      const delta = now - lastClickTime;
      lastClickTime = now;
      if (delta < DOUBLE_CLICK_DELAY) {
        e.stopImmediatePropagation();
        e.preventDefault();
        chrome.tabs.query({active: true, currentWindow: true}, (tabs) => {
          if (tabs[0] && tabs[0].id) {
            chrome.tabs.reload(tabs[0].id);
          }
        });
        return;
      }
      loadStreams();
    });
  }
  document.getElementById('streams-clear')?.addEventListener('click', async () => {
    await new Promise(res => chrome.runtime.sendMessage({ type: 'CLEAR_STREAMS' }, res));
    loadStreams();
  });

  // Connect WebSocket for real-time updates
  connectWS();

  // Periodically refresh queue
  setInterval(loadQueue, 3000);
  setInterval(checkServer, 10000);
}

document.addEventListener('DOMContentLoaded', init);

/**
 * Generic stream detector – injected into all pages to detect media streams.
 * Sends STREAM_DETECTED messages to the background service worker.
 */
(function () {
    'use strict';

    const STREAM_RE = /\.(m3u8|mpd|f4m|mp4|webm|mkv|m4v|mov|flv|avi|ogg|mp3|m4a|m4b|aac|wav|flac|opus)(\?|#|$)|\.(ism|isml)\/manifest\/?(\?|#|$)/i;
    const seenUrls = new Set();
    const DATA_URL_SELECTORS = '[data-src],[data-video-src],[data-hls-url],[data-m3u8],[data-url]';

    function checkAndSend(src) {
        if (!src) return;
        try {
            src = new URL(src, location.href).href;
        } catch (e) {
            return;
        }
        if (STREAM_RE.test(src)) {
            sendStreamDetected(src);
        }
    }

    function sendStreamDetected(url, pageTitle) {
        if (!url || seenUrls.has(url)) return;
        seenUrls.add(url);
        try {
            chrome.runtime.sendMessage({
                type: 'STREAM_DETECTED',
                url: url,
                pageTitle: pageTitle || document.title,
                quality: null // will be guessed by background
            });
        } catch (e) {
            // Ignore errors when extension context is invalidated (e.g., during extension reload)
            if (!chrome.runtime.lastError ||
                chrome.runtime.lastError.message !== "Extension context invalidated.") {
                console.error('Failed to send STREAM_DETECTED message:', e);
            }
        }
    }

    function scanElement(root) {
        if (!(root instanceof Element)) return;
        const elements = [root, ...root.querySelectorAll('video, audio, source, ' + DATA_URL_SELECTORS)];
        for (const el of elements) {
            if (el.matches('video, audio, source')) {
                checkAndSend(el.currentSrc || el.src || el.getAttribute('src') || '');
            }
            checkAndSend(
                el.dataset?.src ||
                el.dataset?.videoSrc ||
                el.dataset?.hlsUrl ||
                el.dataset?.m3u8 ||
                el.dataset?.url ||
                ''
            );
        }
    }

    // Scan media already present, and newly inserted/updated media on SPAs.
    scanElement(document.documentElement);
    const observer = new MutationObserver(records => {
        for (const record of records) {
            if (record.type === 'attributes') {
                scanElement(record.target);
            } else {
                record.addedNodes.forEach(scanElement);
            }
        }
    });
    observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['src', 'data-src', 'data-video-src', 'data-hls-url', 'data-m3u8', 'data-url']
    });
    document.addEventListener('loadedmetadata', event => scanElement(event.target), true);

    // 3. Scan inline JSON / script tags for m3u8/mpd URLs (e.g., Next.js __NEXT_DATA__)
    document.querySelectorAll('script[type="application/json"], script#__NEXT_DATA__').forEach(el => {
        const text = el.textContent || '';
        const rx = /https?:\/\/[^\s"'<>]+?\.(?:m3u8|mpd|f4m|mp4|webm|mkv|m4v|mov|flv|avi|ogg|mp3|m4a|m4b|aac|wav|flac|opus)(?:[?#][^\s"'<>]*)?|https?:\/\/[^\s"'<>]+?\.(?:ism|isml)\/manifest(?:[?#][^\s"'<>]*)?/gi;
        let match;
        while ((match = rx.exec(text)) !== null) {
            checkAndSend(match[0]);
        }
    });

})();

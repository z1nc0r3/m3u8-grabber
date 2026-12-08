// Stream Grabber — ISOLATED-world live DOM & playback bridge
// Captures <video>/<source> elements as soon as the user clicks Play or the player mutates the DOM.
(() => {
  if (window.__streamGrabberBridgeInstalled) return;
  window.__streamGrabberBridgeInstalled = true;

  const EVENT_NAME = '__stream_grabber_media';
  // Hard cap on reports per frame so a hostile page cannot flood extension storage.
  const MAX_REPORTS_PER_FRAME = 200;
  const sentUrls = new Set();

  function reportCandidate(cand) {
    if (!cand || typeof cand.url !== 'string' || !cand.url) return;
    if (sentUrls.size >= MAX_REPORTS_PER_FRAME) return;
    if (cand.url.startsWith('blob:') || cand.url.startsWith('data:') || cand.url.startsWith('javascript:')) {
      return;
    }
    let resolved = '';
    try {
      resolved = new URL(cand.url, window.location.href).href;
    } catch {
      return;
    }
    if (!resolved.startsWith('http://') && !resolved.startsWith('https://')) return;

    const dedupeKey = `${resolved}|${cand.source || 'dom'}`;
    if (sentUrls.has(dedupeKey)) return;
    sentUrls.add(dedupeKey);

    // Forward only known, typed fields. The event detail can be forged by the page
    // (content_hook.js shares the page's MAIN world), so the frame URL is NOT forwarded:
    // background.js derives it from the browser-provided sender instead.
    try {
      chrome.runtime.sendMessage({
        action: 'runtime_media_detected',
        item: {
          url: resolved,
          source: cand.source === 'network' ? 'network' : 'dom',
          mimeType: typeof cand.mimeType === 'string' ? cand.mimeType.slice(0, 100) : '',
          contentLength: Number.isFinite(cand.contentLength) ? cand.contentLength : null,
          qualityHint: typeof cand.qualityHint === 'string' ? cand.qualityHint.slice(0, 40) : '',
          isPreviewHint: Boolean(cand.isPreviewHint),
        }
      }).catch(() => {});
    } catch {}
  }

  function inspectVideoElement(video) {
    if (!video || video.tagName !== 'VIDEO') return;
    const dimHint = video.videoHeight ? `${video.videoHeight}p` : '';
    const rect = video.getBoundingClientRect ? video.getBoundingClientRect() : null;
    const isTinyPlayer = rect && rect.width > 0 && rect.width < 260 && rect.height > 0 && rect.height < 180;
    const cls = ((video.className || '') + ' ' + (video.id || '')).toLowerCase();
    const isPreview =
      /(preview|thumb|hover|teaser)/.test(cls) ||
      Boolean(video.muted && video.loop && !video.controls && isTinyPlayer);

    const directSrc = video.currentSrc || video.src;
    if (directSrc && directSrc.startsWith('blob:')) {
      try {
        chrome.runtime.sendMessage({
          action: 'runtime_blob_detected',
        }).catch(() => {});
      } catch {}
    } else if (directSrc) {
      reportCandidate({
        url: directSrc,
        source: 'dom',
        qualityHint: dimHint,
        isPreviewHint: isPreview,
      });
    }

    video.querySelectorAll('source').forEach((srcEl) => {
      const sUrl = srcEl.src || srcEl.getAttribute('data-src');
      if (sUrl) {
        reportCandidate({
          url: sUrl,
          source: 'dom',
          mimeType: srcEl.getAttribute('type') || '',
          qualityHint:
            srcEl.getAttribute('label') ||
            srcEl.getAttribute('res') ||
            srcEl.getAttribute('size') ||
            dimHint,
          isPreviewHint: isPreview,
        });
      }
    });
  }

  // 1. Receive disguised playlist / fetch / XHR detections from MAIN-world content_hook.js
  window.addEventListener(EVENT_NAME, (evt) => {
    if (evt && evt.detail) {
      reportCandidate(evt.detail);
    }
  });

  // 2. Capture-phase media events fire the instant the user clicks Play or src is loaded
  ['loadstart', 'loadedmetadata', 'canplay', 'play', 'playing'].forEach((eventName) => {
    document.addEventListener(
      eventName,
      (e) => {
        if (e.target && e.target.tagName === 'VIDEO') {
          inspectVideoElement(e.target);
        }
      },
      true
    );
  });

  // 3. Watch for dynamically injected <video> / <source> elements after page load
  let scanScheduled = false;
  function scheduleVideoSweep() {
    if (scanScheduled) return;
    scanScheduled = true;
    setTimeout(() => {
      scanScheduled = false;
      document.querySelectorAll('video').forEach(inspectVideoElement);
    }, 350);
  }

  const observer = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.type === 'attributes' && (m.target.tagName === 'VIDEO' || m.target.tagName === 'SOURCE')) {
        scheduleVideoSweep();
        return;
      }
      for (const node of m.addedNodes) {
        if (node.nodeType !== 1) continue;
        if (node.tagName === 'VIDEO' || node.tagName === 'SOURCE' || (node.querySelector && node.querySelector('video'))) {
          scheduleVideoSweep();
          return;
        }
      }
    }
  });

  const startObserver = () => {
    const target = document.documentElement || document;
    if (!target) return;
    observer.observe(target, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['src', 'data-src'],
    });
    document.querySelectorAll('video').forEach(inspectVideoElement);
  };

  if (document.documentElement) {
    startObserver();
  } else {
    document.addEventListener('DOMContentLoaded', startObserver, { once: true });
  }
})();

// Stream Grabber — MAIN-world passive network & MSE observer
// Detects disguised HLS (#EXTM3U), DASH (<MPD), and video/* responses loaded via fetch/XHR after Play is clicked.
(() => {
  if (window.__streamGrabberHookInstalled) return;
  window.__streamGrabberHookInstalled = true;

  const EVENT_NAME = '__stream_grabber_media';
  const MAX_INSPECT_BYTES = 512 * 1024;

  function emit(detail) {
    try {
      window.dispatchEvent(new CustomEvent(EVENT_NAME, { detail }));
    } catch {}
  }

  function looksLikeMediaUrl(url) {
    if (!url || typeof url !== 'string') return false;
    return /\.(?:mp4|webm|m4v|mov|mkv|flv|ogv|m3u8|mpd|vtt|srt)(?:[?#]|$)/i.test(url);
  }

  function inspectTextSnippet(url, text, mimeType) {
    if (!text || typeof text !== 'string') return;
    const trimmed = text.trimStart();
    if (trimmed.startsWith('#EXTM3U')) {
      emit({
        url,
        source: 'network',
        mimeType: mimeType || 'application/vnd.apple.mpegurl',
        frameUrl: window.location.href,
      });
      return;
    }
    if (trimmed.startsWith('<MPD') || (trimmed.startsWith('<?xml') && trimmed.slice(0, 400).includes('<MPD'))) {
      emit({
        url,
        source: 'network',
        mimeType: mimeType || 'application/dash+xml',
        frameUrl: window.location.href,
      });
    }
  }

  // 1. Wrap window.fetch passively
  if (typeof window.fetch === 'function') {
    const origFetch = window.fetch;
    window.fetch = function (...args) {
      let reqUrl = '';
      try {
        const input = args[0];
        reqUrl = typeof input === 'string' ? input : (input && input.url) || '';
        if (reqUrl) reqUrl = new URL(reqUrl, window.location.href).href;
      } catch {}

      const promise = origFetch.apply(this, args);
      promise.then((response) => {
        try {
          if (!response || !response.ok) return;
          const finalUrl = response.url || reqUrl;
          if (!finalUrl || finalUrl.startsWith('blob:') || finalUrl.startsWith('data:')) return;

          const ct = (response.headers.get('content-type') || '').toLowerCase();
          const clHeader = response.headers.get('content-length');
          const cl = clHeader ? parseInt(clHeader, 10) : null;

          if (
            looksLikeMediaUrl(finalUrl) ||
            (ct.startsWith('video/') && !ct.includes('mp2t')) ||
            ct.includes('mpegurl') ||
            ct.includes('dash+xml')
          ) {
            emit({
              url: finalUrl,
              source: 'network',
              mimeType: ct,
              contentLength: Number.isFinite(cl) ? cl : null,
              frameUrl: window.location.href,
            });
            return;
          }

          // Inspect small text/octet responses for disguised #EXTM3U or <MPD manifests
          const shouldPeekText =
            (!ct || ct.includes('text/plain') || ct.includes('octet-stream') || ct.includes('application/json')) &&
            (cl === null || cl <= MAX_INSPECT_BYTES);

          if (shouldPeekText && typeof response.clone === 'function') {
            response.clone().text().then((body) => {
              if (body && body.length <= MAX_INSPECT_BYTES) {
                inspectTextSnippet(finalUrl, body, ct);
              }
            }).catch(() => {});
          }
        } catch {}
      }).catch(() => {});

      return promise;
    };
  }

  // 2. Wrap XMLHttpRequest passively
  if (typeof XMLHttpRequest !== 'undefined') {
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;

    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
      try {
        this.__sgUrl = url ? new URL(String(url), window.location.href).href : '';
      } catch {
        this.__sgUrl = String(url || '');
      }
      return origOpen.call(this, method, url, ...rest);
    };

    XMLHttpRequest.prototype.send = function (...args) {
      this.addEventListener('load', function () {
        try {
          if (this.status < 200 || this.status >= 300) return;
          const finalUrl = this.responseURL || this.__sgUrl;
          if (!finalUrl || finalUrl.startsWith('blob:') || finalUrl.startsWith('data:')) return;

          const ct = (this.getResponseHeader('content-type') || '').toLowerCase();
          const clHeader = this.getResponseHeader('content-length');
          const cl = clHeader ? parseInt(clHeader, 10) : null;

          if (
            looksLikeMediaUrl(finalUrl) ||
            (ct.startsWith('video/') && !ct.includes('mp2t')) ||
            ct.includes('mpegurl') ||
            ct.includes('dash+xml')
          ) {
            emit({
              url: finalUrl,
              source: 'network',
              mimeType: ct,
              contentLength: Number.isFinite(cl) ? cl : null,
              frameUrl: window.location.href,
            });
            return;
          }

          if (
            (this.responseType === '' || this.responseType === 'text') &&
            typeof this.responseText === 'string' &&
            this.responseText.length <= MAX_INSPECT_BYTES
          ) {
            inspectTextSnippet(finalUrl, this.responseText, ct);
          }
        } catch {}
      });
      return origSend.apply(this, args);
    };
  }
})();

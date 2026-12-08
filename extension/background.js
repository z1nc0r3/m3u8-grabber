// Stream Grabber — Background Service Worker
// Captures HLS/DASH streams and direct video files from network traffic + multi-frame DOM/HTML scanning.
// Stores captured streams in chrome.storage.session to survive MV3 service worker suspension.

chrome.action.setBadgeBackgroundColor({ color: '#e02424' });

// ============================================================
// Constants & Media Detection Patterns
// ============================================================

const DIRECT_VIDEO_EXTENSIONS = ['.mp4', '.webm', '.m4v', '.mov', '.mkv', '.flv', '.ogv'];
const SUBTITLE_EXTENSIONS = ['.vtt', '.srt'];
const NON_VIDEO_ASSET_EXT_RE = /\.(?:js|mjs|css|jpg|jpeg|png|gif|webp|avif|svg|ico|woff|woff2|ttf|eot|json|xml|html|htm)(?:$|\?)/i;

// Skip HLS/DASH media segments (.ts, .m4s, init.mp4, seg-1.mp4, etc.)
const SEGMENT_PATTERN = /(?:^|\/)(?:seg|segment|chunk|frag|fragment|part|slice)[-_]?\d+\.(?:mp4|m4v|m4s|ts)|\/init[-_.]?[^/]*\.(?:mp4|m4s)|\/\d+\.(?:m4s|ts)(?:$|\?)/i;

// Minimum size for direct videos when Content-Length/Content-Range is known (50 KB)
const MIN_DIRECT_VIDEO_BYTES = 50 * 1024;
// Direct videos under 2 MB are typically hover-preview thumbnails or short bumpers
const PREVIEW_MAX_BYTES = 2 * 1024 * 1024;
// Large binary/octet-stream responses (>= 5 MB) are likely extensionless video downloads/streams
const OCTET_STREAM_VIDEO_MIN_BYTES = 5 * 1024 * 1024;

// Known resolution patterns found in stream/video URLs
const RESOLUTION_PATTERNS = [
  // Explicit labels: /1080p/, _1080p., -1080p., 1080p_
  { regex: /[/_\-.](\d{3,4})p(?:[/_\-.?\b]|$)/i, group: 1 },
  // Dimensions: 1920x1080, 1280x720
  { regex: /(\d{3,4})x(\d{3,4})/i, group: 2 },
  // Bare numbers in path segments commonly used by CDNs: /1080/, /720/
  { regex: /\/(\d{3,4})\//, group: 1, validate: n => [240, 360, 480, 540, 576, 720, 1080, 1440, 2160, 4320].includes(n) },
];

// Patterns that indicate a master/variant playlist (contains quality options, not actual media)
const MASTER_INDICATORS = [
  'master', 'index', 'playlist', 'variant', 'manifest', 'chunklist_w',
  'level', 'multivariant', 'hls.m3u8', 'main.m3u8'
];

// Patterns that indicate ad/tracking streams (not real content)
const AD_INDICATORS = [
  'preroll', 'midroll', 'postroll', '/ads/', '/ad/', 'vast', 'vpaid',
  'doubleclick', 'googlesyndication', 'adserver', 'adbreak',
  'imasdk', 'admanager', 'spotx', 'ad-', '-ad.', '_ad.', '_ad_'
];

// Patterns that indicate thumbnail/hover preview clips
const PREVIEW_INDICATORS = [
  'preview', 'thumb', 'thumbnail', 'trailer', 'teaser', 'hover', 'sprite',
  '_t.mp4', '-t.mp4', '_p.mp4', 'mediapreview'
];

// ============================================================
// Media Format & Header Helpers
// ============================================================

function getPathnameLower(url) {
  try {
    return new URL(url).pathname.toLowerCase();
  } catch {
    return (url || '').split('?')[0].toLowerCase();
  }
}

function isSegmentUrl(url) {
  const lower = (url || '').toLowerCase();
  if (lower.endsWith('.ts') || lower.includes('.ts?') || lower.endsWith('.m4s') || lower.includes('.m4s?')) {
    return true;
  }
  return SEGMENT_PATTERN.test(getPathnameLower(url));
}

function parseContentDispositionFilename(responseHeaders = []) {
  const cdHeader = responseHeaders.find(h => h.name.toLowerCase() === 'content-disposition');
  if (!cdHeader || !cdHeader.value) return '';
  const match = cdHeader.value.match(/filename\*?=(?:UTF-8''|["']?)([^"';\r\n]+)/i);
  return match ? match[1].trim() : '';
}

function detectMediaFormat(url, contentType = '', extraHint = {}) {
  if (!url) return { format: null, category: null };
  const urlLower = url.toLowerCase();
  if (
    urlLower.startsWith('chrome-extension://') ||
    urlLower.startsWith('data:') ||
    urlLower.startsWith('blob:') ||
    urlLower.startsWith('about:')
  ) {
    return { format: null, category: null };
  }

  if (isSegmentUrl(url)) {
    return { format: null, category: null };
  }

  const ct = (contentType || '').toLowerCase().split(';')[0].trim();
  const pathLower = getPathnameLower(url);
  const dispName = (extraHint.dispositionFilename || '').toLowerCase();

  // Reject clear non-media text/markup/image/script responses
  if (
    ct.startsWith('image/') ||
    ct.startsWith('font/') ||
    ct.includes('text/html') ||
    ct.includes('application/xhtml') ||
    ct.includes('text/css') ||
    ct.includes('javascript')
  ) {
    return { format: null, category: null };
  }

  // 1. Subtitles
  if (
    ct === 'text/vtt' ||
    ct === 'application/x-subrip' ||
    SUBTITLE_EXTENSIONS.some(ext => pathLower.endsWith(ext) || urlLower.includes(`${ext}?`) || dispName.endsWith(ext))
  ) {
    const format = (pathLower.endsWith('.srt') || urlLower.includes('.srt?') || dispName.endsWith('.srt')) ? 'SRT' : 'VTT';
    return { format, category: 'subtitle' };
  }

  // 2. HLS / DASH playlists (check pathname, query string, and Content-Disposition)
  if (ct.includes('mpegurl') || pathLower.endsWith('.m3u8') || urlLower.includes('.m3u8') || dispName.endsWith('.m3u8')) {
    return { format: 'HLS', category: 'hls' };
  }
  if (ct === 'application/dash+xml' || pathLower.endsWith('.mpd') || urlLower.includes('.mpd') || dispName.endsWith('.mpd')) {
    return { format: 'DASH', category: 'dash' };
  }

  // 3. Direct videos by Content-Type (exclude video/mp2t which is raw HLS TS segment)
  if (ct.startsWith('video/') && ct !== 'video/mp2t') {
    if (ct === 'video/mp4') return { format: 'MP4', category: 'direct' };
    if (ct === 'video/webm') return { format: 'WEBM', category: 'direct' };
    if (ct === 'video/quicktime') return { format: 'MOV', category: 'direct' };
    if (ct === 'video/x-matroska') return { format: 'MKV', category: 'direct' };
    if (ct === 'video/x-flv') return { format: 'FLV', category: 'direct' };
    if (ct === 'video/ogg') return { format: 'OGV', category: 'direct' };
    return { format: 'VIDEO', category: 'direct' };
  }

  // 4. Direct videos by URL path extension or Content-Disposition filename
  for (const ext of DIRECT_VIDEO_EXTENSIONS) {
    if (pathLower.endsWith(ext) || dispName.endsWith(ext)) {
      return { format: ext.slice(1).toUpperCase(), category: 'direct' };
    }
  }

  // 5. Fallback for <video>/<audio> requests (details.type === 'media') or large binary/octet-stream responses
  const isOctetOrEmpty = !ct || ct === 'application/octet-stream' || ct === 'binary/octet-stream';
  const hasNonRootPath = (pathLower && pathLower !== '/') || urlLower.includes('?');
  if (isOctetOrEmpty && hasNonRootPath && !NON_VIDEO_ASSET_EXT_RE.test(urlLower)) {
    if (extraHint.requestType === 'media') {
      return { format: 'VIDEO', category: 'direct' };
    }
    if (Number.isFinite(extraHint.contentLength) && extraHint.contentLength >= OCTET_STREAM_VIDEO_MIN_BYTES) {
      return { format: 'VIDEO', category: 'direct' };
    }
    if (extraHint.fromDomVideo) {
      return { format: 'VIDEO', category: 'direct' };
    }
  }

  return { format: null, category: null };
}

function parseContentSize(responseHeaders = []) {
  // Prefer total length from Content-Range (e.g. "bytes 0-1048575/154829104") for 206 Partial Content
  const rangeHeader = responseHeaders.find(h => h.name.toLowerCase() === 'content-range');
  if (rangeHeader && rangeHeader.value) {
    const match = rangeHeader.value.match(/\/(\d+)\s*$/);
    if (match) {
      const total = parseInt(match[1], 10);
      if (Number.isFinite(total) && total > 0) return total;
    }
  }

  const lenHeader = responseHeaders.find(h => h.name.toLowerCase() === 'content-length');
  if (lenHeader && lenHeader.value) {
    const len = parseInt(lenHeader.value, 10);
    if (Number.isFinite(len) && len >= 0) return len;
  }

  return null;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

// ============================================================
// Stream Analysis Engine
// ============================================================

function analyzeStreamBasic(streamObj) {
  const url = streamObj.url;
  const urlLower = url.toLowerCase();
  const pathOnly = getPathnameLower(url);
  let { format, category } = detectMediaFormat(url, streamObj.contentType || '', {
    fromDomVideo: streamObj.source === 'dom',
    contentLength: streamObj.contentLength,
  });
  // Fall back to what was detected at capture time (e.g. extensionless <video> requests
  // classified via details.type === 'media', which isn't available here).
  if (!category && streamObj.category) {
    format = streamObj.format || null;
    category = streamObj.category;
  }

  const analysis = {
    format: format || 'HLS',
    category: category || 'hls',
    quality: null,
    qualityNum: 0,
    sizeLabel: formatBytes(streamObj.contentLength),
    type: 'media',       // 'master' | 'dash' | 'direct' | 'media' | 'audio' | 'preview' | 'ad' | 'subtitle'
    typeLabel: 'Media',
    isDuplicate: false,
    score: 50,
  };

  // 1. Detect resolution / quality from URL or DOM hint
  for (const pattern of RESOLUTION_PATTERNS) {
    const match = urlLower.match(pattern.regex);
    if (match) {
      const num = parseInt(match[pattern.group], 10);
      if (pattern.validate && !pattern.validate(num)) continue;
      if (num >= 100 && num <= 8640) {
        analysis.quality = `${num}p`;
        analysis.qualityNum = num;
        break;
      }
    }
  }

  if (!analysis.quality && streamObj.qualityHint) {
    const hintMatch = String(streamObj.qualityHint).match(/(\d{3,4})/);
    if (hintMatch) {
      const num = parseInt(hintMatch[1], 10);
      if (num >= 100 && num <= 8640) {
        analysis.quality = `${num}p`;
        analysis.qualityNum = num;
      }
    }
  }

  // 2. Detect stream type & score
  const isAd = AD_INDICATORS.some(kw => urlLower.includes(kw));
  const isSubtitle = analysis.category === 'subtitle';
  const isMaster = analysis.category === 'hls' && MASTER_INDICATORS.some(kw => pathOnly.includes(kw));
  const isAudioOnly = analysis.category === 'hls' && /audio[\-_\/.]|\/audio\//i.test(urlLower) && !/video/i.test(pathOnly);
  const isSmallDirect =
    analysis.category === 'direct' &&
    Number.isFinite(streamObj.contentLength) &&
    streamObj.contentLength > 0 &&
    streamObj.contentLength < PREVIEW_MAX_BYTES;
  const isPreview =
    analysis.category === 'direct' &&
    (Boolean(streamObj.isPreviewHint) || isSmallDirect || PREVIEW_INDICATORS.some(kw => urlLower.includes(kw)));

  if (isAd) {
    analysis.type = 'ad';
    analysis.typeLabel = 'Ad';
    analysis.score = 5;
  } else if (isSubtitle) {
    analysis.type = 'subtitle';
    analysis.typeLabel = 'Subtitle';
    analysis.score = 10;
  } else if (isPreview) {
    analysis.type = 'preview';
    analysis.typeLabel = 'Preview';
    analysis.score = 20;
  } else if (isMaster) {
    analysis.type = 'master';
    analysis.typeLabel = 'Master';
    analysis.score = 90;
  } else if (analysis.category === 'dash') {
    analysis.type = 'dash';
    analysis.typeLabel = 'DASH';
    analysis.score = 88;
  } else if (analysis.category === 'direct') {
    analysis.type = 'direct';
    analysis.typeLabel = 'Direct Video';
    analysis.score = 76;

    if (analysis.qualityNum > 0) {
      analysis.score += Math.min(18, Math.floor(analysis.qualityNum / 100));
    }
    if (Number.isFinite(streamObj.contentLength)) {
      if (streamObj.contentLength >= 200 * 1024 * 1024) analysis.score += 14;
      else if (streamObj.contentLength >= 50 * 1024 * 1024) analysis.score += 10;
      else if (streamObj.contentLength >= 10 * 1024 * 1024) analysis.score += 6;
    }
  } else if (isAudioOnly) {
    analysis.type = 'audio';
    analysis.typeLabel = 'Audio';
    analysis.score = 30;
  } else {
    analysis.type = 'media';
    analysis.typeLabel = 'Media';
    analysis.score = 60;
  }

  // 3. Boost HLS media playlists by quality
  if (analysis.type === 'media' && analysis.qualityNum > 0) {
    analysis.score += Math.min(35, Math.floor(analysis.qualityNum / 60));
  }

  // Slight preference for live network captures (they carry exact request headers)
  if (streamObj.source === 'network' && analysis.score > 25) {
    analysis.score += 2;
  }

  return analysis;
}

// Extract a normalized base path for duplicate comparison
function getBasePath(url) {
  try {
    const parsed = new URL(url);
    const tokenMatch = parsed.pathname.match(/\/([a-zA-Z0-9_\-]{20,})/);
    if (tokenMatch) {
      return tokenMatch[1].toLowerCase();
    }

    let path = parsed.pathname.toLowerCase();
    path = path.replace(/\/\d{3,4}p?\//g, '/*/');
    path = path.replace(/\/[a-f0-9]{32,}\//g, '/*/');
    return parsed.hostname + path;
  } catch {
    return url;
  }
}

function analyzeAllStreams(streams) {
  const analyzed = streams.map(s => ({
    ...s,
    analysis: analyzeStreamBasic(s)
  }));

  const seenTokens = new Map();

  analyzed.forEach((s, idx) => {
    const prefix = `${s.analysis.category}-`;
    const token = prefix + getBasePath(s.url);
    if (!seenTokens.has(token)) {
      seenTokens.set(token, { index: idx, score: s.analysis.score });
    } else {
      const existing = seenTokens.get(token);
      if (s.analysis.score > existing.score) {
        analyzed[existing.index].analysis.isDuplicate = true;
        analyzed[existing.index].analysis.score -= 20;
        seenTokens.set(token, { index: idx, score: s.analysis.score });
      } else {
        s.analysis.isDuplicate = true;
        s.analysis.score -= 20;
      }
    }
  });

  return analyzed;
}

// ============================================================
// Serialized Session Storage Helpers
// ============================================================

let storageQueue = Promise.resolve();

function enqueueStorageOp(fn) {
  const next = storageQueue.then(fn, fn);
  storageQueue = next.catch(() => {});
  return next;
}

async function getTabStreams() {
  const result = await chrome.storage.session.get('tabStreams');
  return result.tabStreams || {};
}

async function setTabStreams(tabStreams) {
  await chrome.storage.session.set({ tabStreams });
}

async function getTabInspector() {
  const result = await chrome.storage.session.get('tabInspector');
  return result.tabInspector || {};
}

async function setTabInspector(tabInspector) {
  await chrome.storage.session.set({ tabInspector });
}

function recordInspectorEntry(tabId, entry) {
  if (tabId < 0 || !entry || !entry.url) return Promise.resolve();
  return enqueueStorageOp(async () => {
    const inspector = await getTabInspector();
    if (!inspector[tabId]) {
      inspector[tabId] = { requests: [], blobFrames: [] };
    }
    const list = inspector[tabId].requests;
    const existingIdx = list.findIndex(r => r.url === entry.url);
    if (existingIdx !== -1) {
      list[existingIdx] = { ...list[existingIdx], ...entry };
    } else {
      list.unshift(entry);
      if (list.length > 45) list.length = 45;
    }
    await setTabInspector(inspector);
  });
}

function recordInspectorBlob(tabId, frameUrl) {
  if (tabId < 0 || !frameUrl) return Promise.resolve();
  return enqueueStorageOp(async () => {
    const inspector = await getTabInspector();
    if (!inspector[tabId]) {
      inspector[tabId] = { requests: [], blobFrames: [] };
    }
    if (!inspector[tabId].blobFrames.includes(frameUrl)) {
      inspector[tabId].blobFrames.push(frameUrl);
      await setTabInspector(inspector);
    }
  });
}

async function resolveTabIdForOrigin(originUrl) {
  if (!originUrl) return -1;
  let targetOrigin = '';
  try {
    targetOrigin = new URL(originUrl).origin;
  } catch {
    return -1;
  }
  try {
    const tabs = await chrome.tabs.query({});
    const activeMatch = tabs.find(t => t.active && t.url && t.url.startsWith(targetOrigin));
    if (activeMatch) return activeMatch.id;
    const anyMatch = tabs.find(t => t.url && t.url.startsWith(targetOrigin));
    return anyMatch ? anyMatch.id : -1;
  } catch {
    return -1;
  }
}

function mergeStreamEntry(existing, incoming) {
  // Prefer network-captured headers over DOM/HTML fallback headers
  const preferIncomingHeaders = incoming.source === 'network' || existing.source !== 'network';
  return {
    url: existing.url,
    referer: preferIncomingHeaders ? (incoming.referer || existing.referer || '') : (existing.referer || incoming.referer || ''),
    userAgent: preferIncomingHeaders ? (incoming.userAgent || existing.userAgent || '') : (existing.userAgent || incoming.userAgent || ''),
    cookie: preferIncomingHeaders ? (incoming.cookie || existing.cookie || '') : (existing.cookie || incoming.cookie || ''),
    origin: preferIncomingHeaders ? (incoming.origin || existing.origin || '') : (existing.origin || incoming.origin || ''),
    contentType: incoming.contentType || existing.contentType || '',
    contentLength: Number.isFinite(incoming.contentLength) ? incoming.contentLength : existing.contentLength,
    qualityHint: incoming.qualityHint || existing.qualityHint || '',
    isPreviewHint: incoming.source === 'dom' ? Boolean(incoming.isPreviewHint) : Boolean(existing.isPreviewHint || incoming.isPreviewHint),
    source: existing.source === 'network' || incoming.source === 'network' ? 'network' : (incoming.source || existing.source || 'dom'),
    format: incoming.category ? (incoming.format || null) : (existing.format || null),
    category: incoming.category || existing.category || null,
  };
}

// Fields persisted per stream (everything except the derived `analysis`).
const STREAM_FIELDS = [
  'url', 'referer', 'userAgent', 'cookie', 'origin', 'contentType', 'contentLength',
  'qualityHint', 'isPreviewHint', 'source', 'format', 'category',
];

function sameStreamFields(a, b) {
  return STREAM_FIELDS.every(k => (a[k] ?? null) === (b[k] ?? null));
}

// Per-tab cap so a page (or a very chatty player) cannot exhaust chrome.storage.session.
const MAX_STREAMS_PER_TAB = 150;

function updateBadgeAndNotify(tabId, analyzed) {
  const realCount = analyzed.filter(
    s => s.analysis && s.analysis.type !== 'ad' && s.analysis.type !== 'preview'
  ).length;
  const displayCount = realCount > 0 ? realCount : analyzed.filter(s => s.analysis && s.analysis.type !== 'ad').length;

  chrome.action.setBadgeText({
    tabId,
    text: displayCount > 0 ? String(displayCount) : ''
  }).catch(() => {});

  chrome.runtime.sendMessage({
    action: 'streams_updated',
    tabId,
    streams: analyzed
  }).catch(() => {});
}

function upsertStreams(tabId, items) {
  if (!items || items.length === 0 || tabId < 0) return Promise.resolve([]);

  return enqueueStorageOp(async () => {
    const tabStreams = await getTabStreams();
    if (!tabStreams[tabId]) {
      tabStreams[tabId] = [];
    }

    let changed = false;
    for (const item of items) {
      if (!item || !item.url) continue;
      const existingIdx = tabStreams[tabId].findIndex(s => s.url === item.url);
      if (existingIdx === -1) {
        tabStreams[tabId].push({
          url: item.url,
          referer: item.referer || '',
          userAgent: item.userAgent || '',
          cookie: item.cookie || '',
          origin: item.origin || '',
          contentType: item.contentType || '',
          contentLength: Number.isFinite(item.contentLength) ? item.contentLength : null,
          qualityHint: item.qualityHint || '',
          isPreviewHint: Boolean(item.isPreviewHint),
          source: item.source || 'network',
          format: item.format || null,
          category: item.category || null,
        });
        changed = true;
      } else {
        const existing = tabStreams[tabId][existingIdx];
        const merged = mergeStreamEntry(existing, item);
        // Compare persisted fields only: stored entries also carry the derived `analysis`
        if (!sameStreamFields(merged, existing)) {
          tabStreams[tabId][existingIdx] = merged;
          changed = true;
        }
      }
    }

    if (tabStreams[tabId].length > MAX_STREAMS_PER_TAB) {
      // Evict the oldest entries
      tabStreams[tabId].splice(0, tabStreams[tabId].length - MAX_STREAMS_PER_TAB);
      changed = true;
    }

    const analyzed = analyzeAllStreams(tabStreams[tabId]);
    if (changed) {
      tabStreams[tabId] = analyzed;
      await setTabStreams(tabStreams);
      updateBadgeAndNotify(tabId, analyzed);
    }
    return analyzed;
  });
}

// ============================================================
// Network Interception (onBeforeSendHeaders + onHeadersReceived)
// ============================================================

// In-memory correlation map between requestId -> request headers
const pendingRequests = new Map();

function prunePendingRequests() {
  if (pendingRequests.size < 250) return;
  const cutoff = Date.now() - 60_000;
  for (const [id, entry] of pendingRequests.entries()) {
    if (entry.timestamp < cutoff) {
      pendingRequests.delete(id);
    }
  }
}

function extractRequestHeaders(requestHeaders = []) {
  const getHeader = (name) => {
    const found = requestHeaders.find(h => h.name.toLowerCase() === name);
    return found ? found.value : '';
  };
  return {
    referer: getHeader('referer'),
    userAgent: getHeader('user-agent'),
    cookie: getHeader('cookie'),
    origin: getHeader('origin'),
  };
}

chrome.tabs.onRemoved.addListener((tabId) => {
  enqueueStorageOp(async () => {
    const tabStreams = await getTabStreams();
    delete tabStreams[tabId];
    await setTabStreams(tabStreams);

    const inspector = await getTabInspector();
    delete inspector[tabId];
    await setTabInspector(inspector);
  });
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading') {
    enqueueStorageOp(async () => {
      const tabStreams = await getTabStreams();
      delete tabStreams[tabId];
      await setTabStreams(tabStreams);

      const inspector = await getTabInspector();
      delete inspector[tabId];
      await setTabInspector(inspector);

      chrome.action.setBadgeText({ tabId, text: '' }).catch(() => {});
    });
  }
});

chrome.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    const { url, tabId, requestId } = details;
    if (!url || url.startsWith('chrome-extension://')) return;

    const headers = extractRequestHeaders(details.requestHeaders);
    prunePendingRequests();
    pendingRequests.set(requestId, {
      tabId,
      url,
      type: details.type,
      ...headers,
      timestamp: Date.now()
    });

    // Capture playlists and subtitles immediately so fast/aborted streams are never missed
    if (tabId >= 0) {
      const { format, category } = detectMediaFormat(url);
      if (category === 'hls' || category === 'dash' || category === 'subtitle') {
        upsertStreams(tabId, [{
          url,
          ...headers,
          source: 'network',
          format,
          category,
        }]);
      }
    }
  },
  { urls: ["<all_urls>"] },
  ["requestHeaders", "extraHeaders"]
);

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    const { url, tabId, requestId, statusCode, responseHeaders, type } = details;
    const pending = pendingRequests.get(requestId);
    if (!url || url.startsWith('chrome-extension://')) return;

    const ctHeader = (responseHeaders || []).find(h => h.name.toLowerCase() === 'content-type');
    const contentType = ctHeader ? ctHeader.value : '';
    const ctLower = contentType.toLowerCase();
    const contentLength = parseContentSize(responseHeaders);
    const dispositionFilename = parseContentDispositionFilename(responseHeaders);

    // Log interesting non-asset requests into the tab Inspector (so user can inspect without DevTools)
    if (
      tabId >= 0 &&
      type !== 'image' &&
      type !== 'stylesheet' &&
      type !== 'font' &&
      type !== 'script' &&
      type !== 'main_frame' &&
      !ctLower.startsWith('image/') &&
      !ctLower.startsWith('text/css') &&
      !ctLower.startsWith('font/') &&
      !ctLower.includes('javascript') &&
      !NON_VIDEO_ASSET_EXT_RE.test(url) &&
      !isSegmentUrl(url)
    ) {
      recordInspectorEntry(tabId, {
        url,
        type,
        statusCode,
        contentType: contentType.split(';')[0].trim(),
        contentLength,
        referer: (pending && pending.referer) || details.initiator || '',
        timestamp: Date.now(),
      });
    }

    // Ignore redirects (3xx) and errors (4xx/5xx) for automatic stream capture
    if (statusCode >= 300) return;

    const { format, category } = detectMediaFormat(url, contentType, {
      requestType: type,
      contentLength,
      dispositionFilename,
    });
    if (!category) return;

    // Ignore tiny non-playlist/non-subtitle files (e.g. 2-byte range probes or tracking pixels)
    if (category === 'direct' && contentLength !== null && contentLength < MIN_DIRECT_VIDEO_BYTES) {
      return;
    }

    const fallbackReferer = details.initiator || '';
    const headers = pending ? {
      referer: pending.referer || fallbackReferer,
      userAgent: pending.userAgent || navigator.userAgent,
      cookie: pending.cookie || '',
      origin: pending.origin || fallbackReferer,
    } : {
      referer: fallbackReferer,
      userAgent: navigator.userAgent,
      cookie: '',
      origin: fallbackReferer,
    };

    const item = {
      url,
      ...headers,
      contentType,
      contentLength,
      source: 'network',
      format,
      category,
    };

    if (tabId >= 0) {
      upsertStreams(tabId, [item]);
    } else {
      // Service Worker / Worker request (tabId === -1): match back to open tab by origin
      resolveTabIdForOrigin(headers.referer || details.initiator).then((resolvedTabId) => {
        if (resolvedTabId >= 0) {
          upsertStreams(resolvedTabId, [item]);
        }
      });
    }
  },
  { urls: ["<all_urls>"] },
  ["responseHeaders", "extraHeaders"]
);

chrome.webRequest.onCompleted.addListener(
  (details) => pendingRequests.delete(details.requestId),
  { urls: ["<all_urls>"] }
);

chrome.webRequest.onErrorOccurred.addListener(
  (details) => pendingRequests.delete(details.requestId),
  { urls: ["<all_urls>"] }
);

// ============================================================
// Multi-Frame DOM & HTML Media Scanner
// ============================================================

// Executed directly inside the target tab and all its iframes via chrome.scripting.executeScript
function pageMediaScanner() {
  const results = new Map(); // normalizedUrl -> candidate object
  const frameUrl = window.location.href;
  let hasBlobVideo = false;

  const MEDIA_EXT_RE = /\.(?:mp4|webm|m4v|mov|mkv|flv|ogv|m3u8|mpd|vtt|srt)(?:[?#][^\s"'`<>\\]*)?$/i;
  const HTML_URL_RE = /(?:https?:\/\/|\/\/)[^\s"'`<>\\(){}\[\]]+?\.(?:mp4|webm|m4v|mov|mkv|m3u8|mpd|vtt|srt)(?:\?[^\s"'`<>\\(){}\[\]]*)?/gi;
  const RELATIVE_VIDEO_RE = /["'`]((?:\/[^"'`\s<>\\]+)\.(?:mp4|webm|m4v|mov|m3u8|mpd)(?:\?[^"'`\s<>\\]*)?)["'`]/gi;
  const PLAYER_KEY_RE = /["']?(?:video_url|videoUrl|mp4|hls|m3u8|stream_url|streamUrl|contentUrl|hd_url|sd_url|file)["']?\s*[:=]\s*["']((?:https?:\/\/|\/\/)[^"'\s<>\\]+)["']/gi;
  const ENCODED_URL_RE = /https?%3A%2F%2F[^\s"'`<>\\&]+/gi;

  // Traverse both Document and open Shadow DOM roots
  function queryAllDeep(selector, root = document) {
    const out = [];
    try {
      out.push(...root.querySelectorAll(selector));
      const all = root.querySelectorAll('*');
      for (const el of all) {
        if (el.shadowRoot) {
          out.push(...queryAllDeep(selector, el.shadowRoot));
        }
      }
    } catch {}
    return out;
  }

  function resolveUrl(raw) {
    if (!raw || typeof raw !== 'string') return null;
    const cleaned = raw.trim().replace(/&amp;/g, '&');
    if (cleaned.startsWith('blob:')) {
      hasBlobVideo = true;
      return null;
    }
    if (!cleaned || cleaned.startsWith('data:') || cleaned.startsWith('javascript:')) {
      return null;
    }
    if (cleaned.includes('{') || cleaned.includes('}')) return null;
    try {
      const resolved = new URL(cleaned, frameUrl).href;
      if (!resolved.startsWith('http://') && !resolved.startsWith('https://')) return null;
      return resolved;
    } catch {
      return null;
    }
  }

  function addCandidate(rawUrl, source, { qualityHint = '', mimeType = '', isPreviewHint = false } = {}) {
    const resolved = resolveUrl(rawUrl);
    if (!resolved) return;

    const existing = results.get(resolved);
    if (!existing) {
      results.set(resolved, {
        url: resolved,
        source,
        frameUrl,
        qualityHint: qualityHint || '',
        mimeType: mimeType || '',
        isPreviewHint: Boolean(isPreviewHint),
      });
    } else {
      if (source === 'dom' && existing.source !== 'dom') {
        existing.source = 'dom';
      }
      if (!existing.qualityHint && qualityHint) {
        existing.qualityHint = qualityHint;
      }
      if (!existing.mimeType && mimeType) {
        existing.mimeType = mimeType;
      }
      if (!isPreviewHint) {
        existing.isPreviewHint = false;
      }
    }
  }

  function looksLikePreviewElement(el) {
    if (!el) return false;
    const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    const isTinyPlayer = rect && rect.width > 0 && rect.width < 260 && rect.height > 0 && rect.height < 180;
    const cls = ((el.className || '') + ' ' + (el.id || '')).toLowerCase();
    const parentCls = el.parentElement ? ((el.parentElement.className || '') + ' ' + (el.parentElement.id || '')).toLowerCase() : '';
    if (/(preview|thumb|hover|teaser)/.test(cls) || /(preview|thumb|hover|teaser)/.test(parentCls)) {
      return true;
    }
    if (el.muted && el.loop && !el.controls && isTinyPlayer) {
      return true;
    }
    return false;
  }

  // 1. Live <video> elements (including inside Shadow DOM) and their <source> / <track> children
  queryAllDeep('video').forEach((video) => {
    const isPreview = looksLikePreviewElement(video);
    const dimHint = video.videoHeight ? `${video.videoHeight}p` : '';

    if (video.currentSrc) addCandidate(video.currentSrc, 'dom', { qualityHint: dimHint, isPreviewHint: isPreview });
    if (video.src) addCandidate(video.src, 'dom', { qualityHint: dimHint, isPreviewHint: isPreview });

    video.querySelectorAll('source').forEach((srcEl) => {
      const labelHint =
        srcEl.getAttribute('label') ||
        srcEl.getAttribute('res') ||
        srcEl.getAttribute('size') ||
        srcEl.getAttribute('title') ||
        dimHint;
      const mimeType = srcEl.getAttribute('type') || '';
      if (srcEl.src) addCandidate(srcEl.src, 'dom', { qualityHint: labelHint, mimeType, isPreviewHint: isPreview });
      const dataSrc = srcEl.getAttribute('data-src');
      if (dataSrc) addCandidate(dataSrc, 'dom', { qualityHint: labelHint, mimeType, isPreviewHint: isPreview });
    });

    video.querySelectorAll('track').forEach((trackEl) => {
      if (trackEl.src) addCandidate(trackEl.src, 'dom', {});
    });
  });

  // 2. Resource Timing entries initiated directly by <video> elements (catches extensionless video URLs!)
  try {
    performance.getEntriesByType('resource').forEach((entry) => {
      if (entry.initiatorType === 'video' && entry.name) {
        addCandidate(entry.name, 'dom', {});
      }
    });
  } catch {}

  // 3. Meta tags, preload links, anchors, iframe query params, and common player data attributes
  queryAllDeep('meta[property*="video"], meta[name="twitter:player:stream"], link[rel="preload"][as="video"]').forEach((el) => {
    const val = el.getAttribute('content') || el.getAttribute('href');
    if (val && MEDIA_EXT_RE.test(val)) {
      addCandidate(val, 'html');
    }
  });

  queryAllDeep('a[href]').forEach((a) => {
    const href = a.getAttribute('href');
    if (href && MEDIA_EXT_RE.test(href)) {
      addCandidate(href, 'html');
    }
  });

  queryAllDeep('iframe[src], iframe[data-src]').forEach((iframe) => {
    const raw = iframe.getAttribute('src') || iframe.getAttribute('data-src') || '';
    const encodedMatches = raw.match(ENCODED_URL_RE) || [];
    for (const enc of encodedMatches) {
      try {
        const decoded = decodeURIComponent(enc);
        if (MEDIA_EXT_RE.test(decoded)) {
          addCandidate(decoded, 'html');
        }
      } catch {}
    }
  });

  const dataAttrs = ['data-src', 'data-video', 'data-video-src', 'data-mp4', 'data-hls', 'data-stream', 'data-file', 'data-url', 'data-src-hd', 'data-src-sd'];
  queryAllDeep(dataAttrs.map(attr => `[${attr}]`).join(',')).forEach((el) => {
    const isPreview = looksLikePreviewElement(el);
    for (const attr of dataAttrs) {
      const val = el.getAttribute(attr);
      if (val && (MEDIA_EXT_RE.test(val) || attr === 'data-mp4' || attr === 'data-hls' || attr === 'data-video-src')) {
        const hint = attr.includes('hd') ? '1080p' : '';
        addCandidate(val, attr === 'data-mp4' || attr === 'data-hls' || attr === 'data-video-src' ? 'dom' : 'html', {
          qualityHint: hint,
          isPreviewHint: isPreview,
        });
      }
    }
  });

  // 4. Deep scan of <script> blocks (including JSON-LD) and full HTML markup
  const chunksToScan = [];
  document.querySelectorAll('script').forEach((script) => {
    if (script.textContent) {
      chunksToScan.push(script.textContent);
    }
  });
  if (document.documentElement && document.documentElement.innerHTML) {
    chunksToScan.push(document.documentElement.innerHTML);
  }

  for (const rawChunk of chunksToScan) {
    const normalized = rawChunk
      .replace(/\\\//g, '/')
      .replace(/\\x2[fF]/g, '/')
      .replace(/\\u002[fF]/g, '/')
      .replace(/\\x26/g, '&')
      .replace(/\\u0026/g, '&')
      .replace(/&amp;/g, '&');

    const absMatches = normalized.match(HTML_URL_RE) || [];
    for (const m of absMatches) {
      addCandidate(m, 'html');
    }

    let relMatch;
    RELATIVE_VIDEO_RE.lastIndex = 0;
    while ((relMatch = RELATIVE_VIDEO_RE.exec(normalized)) !== null) {
      if (relMatch[1]) {
        addCandidate(relMatch[1], 'html');
      }
    }

    let keyMatch;
    PLAYER_KEY_RE.lastIndex = 0;
    while ((keyMatch = PLAYER_KEY_RE.exec(normalized)) !== null) {
      if (keyMatch[1]) {
        addCandidate(keyMatch[1], 'dom');
      }
    }

    const encMatches = normalized.match(ENCODED_URL_RE) || [];
    for (const enc of encMatches) {
      try {
        const decoded = decodeURIComponent(enc);
        if (MEDIA_EXT_RE.test(decoded)) {
          addCandidate(decoded, 'html');
        }
      } catch {}
    }
  }

  return {
    candidates: Array.from(results.values()),
    hasBlobVideo,
  };
}

// Build the Cookie header the browser itself would send to `url`.
// Only cookies scoped to the media URL are used: cookies of the embedding page/frame
// must never be forwarded to a (possibly third-party) media host.
async function getCookieHeaderForUrl(url) {
  if (!url) return '';
  try {
    const cookies = await chrome.cookies.getAll({ url });
    return cookies.map(c => `${c.name}=${c.value}`).join('; ');
  } catch {
    // Ignore invalid or restricted URLs
    return '';
  }
}

async function scanTabForMedia(tabId) {
  let injections = [];
  try {
    // Inject per-frame via webNavigation.getAllFrames so one sandboxed/ad iframe never blocks other frames
    const frames = await chrome.webNavigation.getAllFrames({ tabId }).catch(() => null);
    if (Array.isArray(frames) && frames.length > 0) {
      const injectable = frames.filter(
        f => f.url && (f.url.startsWith('http://') || f.url.startsWith('https://') || f.url === 'about:blank')
      );
      const settled = await Promise.allSettled(
        injectable.map(f =>
          chrome.scripting.executeScript({
            target: { tabId, frameIds: [f.frameId] },
            func: pageMediaScanner,
          })
        )
      );
      for (const s of settled) {
        if (s.status === 'fulfilled' && Array.isArray(s.value)) {
          injections.push(...s.value);
        }
      }
    } else {
      injections = await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: pageMediaScanner,
      });
    }
  } catch (err) {
    return { success: false, error: err.message || 'Cannot scan this page.', streams: [], hasBlobVideo: false };
  }

  const rawCandidates = [];
  let hasBlobVideo = false;
  for (const frameResult of injections) {
    const res = frameResult.result;
    if (res && Array.isArray(res.candidates)) {
      rawCandidates.push(...res.candidates);
      if (res.hasBlobVideo) hasBlobVideo = true;
    }
  }

  const enriched = [];
  const cookieCache = new Map();
  for (const cand of rawCandidates) {
    const { format, category } = detectMediaFormat(cand.url, cand.mimeType || '', {
      fromDomVideo: cand.source === 'dom',
    });
    if (!category) continue;

    let origin = '';
    try {
      origin = new URL(cand.frameUrl).origin;
    } catch {}

    let cookie = cookieCache.get(cand.url);
    if (cookie === undefined) {
      cookie = await getCookieHeaderForUrl(cand.url);
      cookieCache.set(cand.url, cookie);
    }
    enriched.push({
      format,
      category,
      url: cand.url,
      referer: cand.frameUrl,
      origin,
      userAgent: navigator.userAgent,
      cookie,
      contentType: cand.mimeType || '',
      qualityHint: cand.qualityHint || '',
      isPreviewHint: Boolean(cand.isPreviewHint),
      source: cand.source || 'html',
    });
  }

  if (enriched.length > 0) {
    const streams = await upsertStreams(tabId, enriched);
    return { success: true, foundCount: enriched.length, streams, hasBlobVideo };
  }

  const tabStreams = await getTabStreams();
  const existing = analyzeAllStreams(tabStreams[tabId] || []);
  return { success: true, foundCount: 0, streams: existing, hasBlobVideo };
}

// ============================================================
// Message Listener (Popup UI)
// ============================================================

// Messages from content scripts are page-influenced: never trust URLs they claim for the
// frame. Use the browser-provided sender.url instead (falling back to the tab URL for
// about:blank / srcdoc frames).
function trustedSenderFrameUrl(sender) {
  const candidates = [sender && sender.url, sender && sender.tab && sender.tab.url];
  for (const u of candidates) {
    if (u && (u.startsWith('http://') || u.startsWith('https://'))) return u;
  }
  return '';
}

// Privileged actions (native host, cookies, storage) may only come from extension pages
// such as the popup — never from content scripts running inside web pages.
function isFromExtensionPage(sender) {
  return Boolean(
    sender &&
    sender.id === chrome.runtime.id &&
    !sender.tab &&
    typeof sender.url === 'string' &&
    sender.url.startsWith(chrome.runtime.getURL(''))
  );
}

const CONTENT_SCRIPT_ACTIONS = new Set(['runtime_media_detected', 'runtime_blob_detected']);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.action !== 'string') return false;
  if (!CONTENT_SCRIPT_ACTIONS.has(message.action) && !isFromExtensionPage(sender)) {
    return false;
  }

  if (message.action === 'runtime_media_detected') {
    const tabId = sender && sender.tab ? sender.tab.id : -1;
    const item = message.item;
    if (tabId < 0 || !item || typeof item.url !== 'string' || !item.url) return false;
    if (!item.url.startsWith('http://') && !item.url.startsWith('https://')) return false;

    const mimeType = typeof item.mimeType === 'string' ? item.mimeType : '';
    const contentLength = Number.isFinite(item.contentLength) ? item.contentLength : null;
    const source = item.source === 'network' ? 'network' : 'dom';
    const { format, category } = detectMediaFormat(item.url, mimeType, {
      fromDomVideo: source === 'dom',
      contentLength,
    });
    if (!category) return false;

    (async () => {
      const frameUrl = trustedSenderFrameUrl(sender);
      let origin = '';
      try {
        origin = new URL(frameUrl).origin;
      } catch {}
      const cookie = await getCookieHeaderForUrl(item.url);
      await upsertStreams(tabId, [{
        url: item.url,
        referer: frameUrl,
        origin,
        userAgent: navigator.userAgent,
        cookie,
        contentType: mimeType,
        contentLength,
        qualityHint: typeof item.qualityHint === 'string' ? item.qualityHint.slice(0, 40) : '',
        isPreviewHint: Boolean(item.isPreviewHint),
        source,
        format,
        category,
      }]);
    })();
    return false;
  }

  if (message.action === 'runtime_blob_detected') {
    const tabId = sender && sender.tab ? sender.tab.id : -1;
    const frameUrl = trustedSenderFrameUrl(sender);
    if (tabId >= 0 && frameUrl) {
      recordInspectorBlob(tabId, frameUrl);
    }
    return false;
  }

  if (message.action === 'get_debug_log') {
    const tabId = message.tabId;
    (async () => {
      const inspector = await getTabInspector();
      const entry = inspector[tabId] || { requests: [], blobFrames: [] };
      const frames = await chrome.webNavigation.getAllFrames({ tabId }).catch(() => []);
      sendResponse({
        requests: entry.requests || [],
        blobFrames: entry.blobFrames || [],
        frames: (frames || []).filter(f => f.url && f.url.startsWith('http')).map(f => ({
          frameId: f.frameId,
          url: f.url,
        })),
      });
    })();
    return true;
  }

  if (message.action === 'add_manual_stream') {
    const { tabId, url, referer, contentType, contentLength } = message;
    if (tabId < 0 || !url) {
      sendResponse({ success: false });
      return false;
    }
    (async () => {
      let origin = '';
      try {
        origin = new URL(referer || url).origin;
      } catch {}
      const cookie = await getCookieHeaderForUrl(url);
      const { format, category } = detectMediaFormat(url, contentType || 'video/mp4', { contentLength });
      const streams = await upsertStreams(tabId, [{
        format,
        category,
        url,
        referer: referer || '',
        origin,
        userAgent: navigator.userAgent,
        cookie,
        contentType: contentType || 'video/mp4',
        contentLength: Number.isFinite(contentLength) ? contentLength : null,
        source: 'network',
      }]);
      sendResponse({ success: true, streams });
    })();
    return true;
  }

  if (message.action === 'get_streams') {
    const tabId = message.tabId;
    getTabStreams().then(tabStreams => {
      const streams = tabStreams[tabId] || [];
      const analyzed = analyzeAllStreams(streams);
      sendResponse({ streams: analyzed });
    });
    return true;
  }

  if (message.action === 'scan_page') {
    const tabId = message.tabId;
    scanTabForMedia(tabId).then(result => sendResponse(result));
    return true;
  }

  if (message.action === 'clear_streams') {
    const tabId = message.tabId;
    enqueueStorageOp(async () => {
      const tabStreams = await getTabStreams();
      delete tabStreams[tabId];
      await setTabStreams(tabStreams);

      const inspector = await getTabInspector();
      delete inspector[tabId];
      await setTabInspector(inspector);

      chrome.action.setBadgeText({ tabId, text: '' }).catch(() => {});
    }).then(() => sendResponse({ success: true }));
    return true;
  }

  if (message.action === 'download_page') {
    const { url, filename } = message;
    (async () => {
      let origin = '';
      try {
        origin = new URL(url).origin;
      } catch {}
      const cookie = await getCookieHeaderForUrl(url);
      chrome.runtime.sendNativeMessage(
        'com.stream.loader',
        {
          action: 'download',
          url,
          filename: filename || '',
          output_dir: '',
          format: 'best',
          headers: {
            referer: url,
            userAgent: navigator.userAgent,
            cookie,
            origin,
          }
        },
        (response) => {
          const lastError = chrome.runtime.lastError;
          if (lastError) {
            sendResponse({
              success: false,
              error: lastError.message + ". Make sure the native host is registered properly."
            });
          } else {
            sendResponse(response);
          }
        }
      );
    })();
    return true;
  }

  if (message.action === 'download_stream') {
    const { url, filename, output_dir, format, headers, kind, subtitle_ext } = message;

    chrome.runtime.sendNativeMessage(
      'com.stream.loader',
      {
        action: 'download',
        url,
        filename: filename || '',
        output_dir: output_dir || '',
        format: format || 'best',
        headers: headers || {},
        kind: kind === 'subtitle' ? 'subtitle' : '',
        subtitle_ext: subtitle_ext === 'srt' ? 'srt' : 'vtt',
      },
      (response) => {
        const lastError = chrome.runtime.lastError;
        if (lastError) {
          console.error("Native Messaging Error:", lastError);
          sendResponse({
            success: false,
            error: lastError.message + ". Make sure the native host is registered properly."
          });
        } else {
          sendResponse(response);
        }
      }
    );
    return true;
  }
});

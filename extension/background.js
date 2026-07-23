// m3u8 Grabber — Background Service Worker
// Stores captured streams in chrome.storage.session to survive service worker suspension (MV3).

// Set badge color once at startup
chrome.action.setBadgeBackgroundColor({ color: '#e02424' });

// ============================================================
// Stream Analysis Engine
// ============================================================

// Known resolution patterns found in HLS stream URLs
const RESOLUTION_PATTERNS = [
  // Explicit labels: /1080p/, _1080p., -1080p.
  { regex: /[/_\-.](\d{3,4})p[/_\-.\?]/i, group: 1 },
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

function analyzeStream(url, allStreams) {
  const urlLower = url.toLowerCase();
  let pathOnly;
  try {
    const parsed = new URL(url);
    pathOnly = parsed.pathname.toLowerCase();
  } catch {
    pathOnly = urlLower;
  }

  const analysis = {
    quality: null,       // e.g. "1080p", "720p", null
    qualityNum: 0,       // numeric value for sorting (1080, 720, etc.)
    type: 'media',       // 'master' | 'media' | 'audio' | 'ad'
    typeLabel: 'Media',  // Human-readable label
    isDuplicate: false,  // true if another stream has the same base path
    score: 50,           // 0-100 recommendation score
  };

  // 1. Detect resolution / quality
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

  // 2. Detect stream type
  const isMaster = MASTER_INDICATORS.some(kw => pathOnly.includes(kw));
  const isAd = AD_INDICATORS.some(kw => urlLower.includes(kw));
  const isAudioOnly = /audio[\-_\/.]|\/audio\//i.test(urlLower) && !/video/i.test(pathOnly);
  const isSubtitle = /sub|caption|text|vtt/i.test(pathOnly) && pathOnly.endsWith('.m3u8');

  if (isAd) {
    analysis.type = 'ad';
    analysis.typeLabel = 'Ad';
    analysis.score = 5;
  } else if (isSubtitle) {
    analysis.type = 'subtitle';
    analysis.typeLabel = 'Subtitle';
    analysis.score = 10;
  } else if (isMaster) {
    analysis.type = 'master';
    analysis.typeLabel = 'Master';
    // Master playlists are great for yt-dlp since it picks best quality automatically
    analysis.score = 90;
  } else if (isAudioOnly) {
    analysis.type = 'audio';
    analysis.typeLabel = 'Audio';
    analysis.score = 30;
  } else {
    // Regular media playlist
    analysis.type = 'media';
    analysis.typeLabel = 'Media';
    analysis.score = 60;
  }

  // 3. Boost score based on quality (higher res = higher score for media streams)
  if (analysis.type === 'media' && analysis.qualityNum > 0) {
    // Scale: 240p=+5, 480p=+10, 720p=+15, 1080p=+25, 2160p=+35
    analysis.score += Math.min(35, Math.floor(analysis.qualityNum / 60));
  }

  // 4. Detect duplicates (same base path, ignoring query params and resolution segment)
  const basePath = getBasePath(url);
  const isDuplicate = allStreams.some(existing => {
    if (existing.url === url) return false; // Don't compare to self
    return getBasePath(existing.url) === basePath;
  });
  analysis.isDuplicate = isDuplicate;
  if (isDuplicate) {
    analysis.score -= 20;
  }

  return analysis;
}

// Extract a normalized base path for duplicate comparison
// Strips query params, fragments, resolution segments, and common CDN token patterns
function getBasePath(url) {
  try {
    const parsed = new URL(url);
    let path = parsed.pathname.toLowerCase();
    // Remove resolution segments like /1080p/ or /720/
    path = path.replace(/\/\d{3,4}p?\//g, '/*/');
    // Remove common cache-buster or token segments
    path = path.replace(/\/[a-f0-9]{32,}\//g, '/*/');
    return parsed.hostname + path;
  } catch {
    return url;
  }
}

// Re-analyze all streams for a tab (needed because duplicate detection depends on the full list)
function analyzeAllStreams(streams) {
  return streams.map(s => ({
    ...s,
    analysis: analyzeStream(s.url, streams)
  }));
}

// ============================================================
// Session Storage Helpers
// ============================================================

async function getTabStreams() {
  const result = await chrome.storage.session.get('tabStreams');
  return result.tabStreams || {};
}

async function setTabStreams(tabStreams) {
  await chrome.storage.session.set({ tabStreams });
}

// ============================================================
// Event Listeners
// ============================================================

// Clean up streams when a tab is closed
chrome.tabs.onRemoved.addListener(async (tabId) => {
  const tabStreams = await getTabStreams();
  delete tabStreams[tabId];
  await setTabStreams(tabStreams);
});

// Clear streams when a tab navigates to a new page (reloads or new URL)
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (changeInfo.status === 'loading') {
    const tabStreams = await getTabStreams();
    delete tabStreams[tabId];
    await setTabStreams(tabStreams);
    chrome.action.setBadgeText({ tabId: tabId, text: '' });
  }
});

// Intercept network requests to capture .m3u8 URLs and their headers
chrome.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    const url = details.url;
    const tabId = details.tabId;

    if (tabId < 0) return;

    if (url && url.includes('.m3u8') && !url.includes('chrome-extension://')) {
      const requestHeaders = details.requestHeaders || [];
      const refererHeader = requestHeaders.find(h => h.name.toLowerCase() === 'referer');
      const uaHeader = requestHeaders.find(h => h.name.toLowerCase() === 'user-agent');
      const cookieHeader = requestHeaders.find(h => h.name.toLowerCase() === 'cookie');
      const originHeader = requestHeaders.find(h => h.name.toLowerCase() === 'origin');

      const streamObj = {
        url: url,
        referer: refererHeader ? refererHeader.value : '',
        userAgent: uaHeader ? uaHeader.value : '',
        cookie: cookieHeader ? cookieHeader.value : '',
        origin: originHeader ? originHeader.value : ''
      };

      (async () => {
        const tabStreams = await getTabStreams();
        if (!tabStreams[tabId]) {
          tabStreams[tabId] = [];
        }

        // Avoid exact URL duplicates
        const exists = tabStreams[tabId].some(s => s.url === url);
        if (!exists) {
          tabStreams[tabId].push(streamObj);

          // Re-analyze all streams (duplicate detection needs full context)
          const analyzed = analyzeAllStreams(tabStreams[tabId]);
          tabStreams[tabId] = analyzed;
          await setTabStreams(tabStreams);

          // Update badge count (exclude ads from count)
          const realCount = analyzed.filter(s => s.analysis && s.analysis.type !== 'ad').length;
          chrome.action.setBadgeText({ tabId: tabId, text: String(realCount) });

          chrome.runtime.sendMessage({
            action: 'streams_updated',
            tabId: tabId,
            streams: tabStreams[tabId]
          }).catch(() => {});
        }
      })();
    }
  },
  { urls: ["<all_urls>"] },
  ["requestHeaders", "extraHeaders"]
);

// Listen for messages from the popup (UI)
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === 'get_streams') {
    const tabId = message.tabId;
    getTabStreams().then(tabStreams => {
      const streams = tabStreams[tabId] || [];
      // Re-analyze in case the service worker restarted and lost analysis
      const analyzed = streams.map(s => s.analysis ? s : { ...s, analysis: analyzeStream(s.url, streams) });
      sendResponse({ streams: analyzed });
    });
    return true;
  } 
  else if (message.action === 'clear_streams') {
    const tabId = message.tabId;
    getTabStreams().then(async tabStreams => {
      delete tabStreams[tabId];
      await setTabStreams(tabStreams);
      chrome.action.setBadgeText({ tabId: tabId, text: '' });
      sendResponse({ success: true });
    });
    return true;
  }
  else if (message.action === 'download_stream') {
    const { url, filename, output_dir, format, headers } = message;
    
    chrome.runtime.sendNativeMessage(
      'com.stream.loader',
      {
        action: 'download',
        url: url,
        filename: filename || '',
        output_dir: output_dir || '',
        format: format || 'best',
        headers: headers || {}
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

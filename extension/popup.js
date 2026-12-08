document.addEventListener('DOMContentLoaded', async () => {
  const emptyState = document.getElementById('empty-state');
  const streamList = document.getElementById('stream-list');
  const scanBtn = document.getElementById('scan-btn');
  const emptyScanBtn = document.getElementById('empty-scan-btn');
  const clearBtn = document.getElementById('clear-btn');
  const inspectorBtn = document.getElementById('inspector-btn');
  const inspectorPanel = document.getElementById('inspector-panel');
  const inspectorContent = document.getElementById('inspector-content');
  const inspectorRefreshBtn = document.getElementById('inspector-refresh-btn');
  const pageDlBtn = document.getElementById('page-dl-btn');
  const statusDot = document.getElementById('status-dot');
  const statusText = document.getElementById('status-text');

  let currentTabId = null;
  let currentTabUrl = '';
  let currentTabTitle = 'stream';
  let isScanning = false;

  // Utility: escape HTML entities to prevent injection via innerHTML.
  // Quotes are escaped too, because results are also placed inside attribute values.
  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // 1. Get the current active tab details
  const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (activeTab) {
    currentTabId = activeTab.id;
    currentTabUrl = activeTab.url || '';
    currentTabTitle = (activeTab.title || 'stream')
      .replace(/[^a-zA-Z0-9\s-_]/g, '') // Sanitize filename
      .trim()
      .replace(/\s+/g, '_'); // Replace spaces with underscores
  }

  // 2. Test Connection to Native Host
  checkNativeHost();

  // 3. Load Captured Streams, then run a silent HTML/DOM scan across frames
  loadStreams();
  scanPage({ silent: true });

  // 4. Listen for live updates from background.js
  chrome.runtime.onMessage.addListener((message) => {
    if (message.action === 'streams_updated' && message.tabId === currentTabId) {
      renderStreams(message.streams);
    }
  });

  // 5. Handle Scan Page Buttons
  scanBtn.addEventListener('click', () => scanPage({ silent: false }));
  emptyScanBtn.addEventListener('click', () => scanPage({ silent: false }));

  // 6. Handle Clear Button
  clearBtn.addEventListener('click', () => {
    if (currentTabId) {
      chrome.runtime.sendMessage({ action: 'clear_streams', tabId: currentTabId }, () => {
        renderStreams([]);
      });
    }
  });

  // 7. Handle Try Page URL Button (direct yt-dlp extraction fallback)
  pageDlBtn.addEventListener('click', () => {
    if (!currentTabUrl || !currentTabUrl.startsWith('http')) {
      showError('Cannot send this tab URL to yt-dlp.');
      return;
    }
    pageDlBtn.disabled = true;
    pageDlBtn.textContent = 'Launching...';
    chrome.runtime.sendMessage({
      action: 'download_page',
      url: currentTabUrl,
      filename: currentTabTitle,
    }, (response) => {
      pageDlBtn.disabled = false;
      pageDlBtn.textContent = 'Try Page URL';
      if (response && response.success) {
        const origText = statusText.textContent;
        statusText.textContent = 'yt-dlp launched on page URL!';
        statusDot.className = 'status-dot green';
        setTimeout(() => {
          statusText.textContent = origText;
        }, 3000);
      } else {
        showError((response && response.error) || 'Failed to launch yt-dlp.');
      }
    });
  });

  // 8. Handle Inspector Drawer Toggle & Refresh
  inspectorBtn.addEventListener('click', () => {
    const isHidden = inspectorPanel.classList.contains('hidden');
    if (isHidden) {
      inspectorPanel.classList.remove('hidden');
      inspectorBtn.classList.add('active');
      loadInspector();
    } else {
      inspectorPanel.classList.add('hidden');
      inspectorBtn.classList.remove('active');
    }
  });

  inspectorRefreshBtn.addEventListener('click', () => loadInspector());

  function loadInspector() {
    if (!currentTabId) return;
    inspectorContent.innerHTML = '<div class="inspector-empty">Loading tab requests &amp; frames...</div>';

    chrome.runtime.sendMessage({ action: 'get_debug_log', tabId: currentTabId }, (data) => {
      if (chrome.runtime.lastError || !data) {
        inspectorContent.innerHTML = '<div class="inspector-empty">Unable to read inspector log.</div>';
        return;
      }

      const { requests = [], blobFrames = [], frames = [] } = data;
      let html = '';

      if (blobFrames.length > 0) {
        html += '<div class="inspector-section-title">MSE Blob Players Detected</div>';
        blobFrames.forEach((u) => {
          html += `
            <div class="inspector-row">
              <div class="inspector-meta"><span>&lt;video src="blob:..."&gt;</span><span>MSE</span></div>
              <div class="inspector-url">${escapeHtml(u)}</div>
            </div>
          `;
        });
      }

      if (frames.length > 1) {
        html += `<div class="inspector-section-title">Frames &amp; Embeds (${frames.length})</div>`;
        frames.forEach((f) => {
          html += `
            <div class="inspector-row">
              <div class="inspector-meta"><span>Frame #${f.frameId}</span></div>
              <div class="inspector-url">${escapeHtml(f.url)}</div>
              <div class="inspector-row-actions">
                <button class="inspector-mini-btn insp-dl-frame-btn" data-url="${escapeHtml(f.url)}">Send to yt-dlp</button>
                <button class="inspector-mini-btn insp-copy-btn" data-url="${escapeHtml(f.url)}">Copy</button>
              </div>
            </div>
          `;
        });
      }

      html += `<div class="inspector-section-title">Recent Non-Asset Requests (${requests.length})</div>`;
      if (requests.length === 0) {
        html += '<div class="inspector-empty">No requests logged yet. Reload the page or click Play, then Refresh.</div>';
      } else {
        requests.forEach((req) => {
          const sizeStr = Number.isFinite(req.contentLength)
            ? (req.contentLength >= 1048576 ? `${(req.contentLength / 1048576).toFixed(1)} MB` : `${Math.round(req.contentLength / 1024)} KB`)
            : '';
          const metaLeft = `${req.statusCode || ''} ${req.type || ''} ${req.contentType || ''}`.trim();
          html += `
            <div class="inspector-row">
              <div class="inspector-meta"><span>${escapeHtml(metaLeft)}</span><span>${escapeHtml(sizeStr)}</span></div>
              <div class="inspector-url">${escapeHtml(req.url)}</div>
              <div class="inspector-row-actions">
                <button class="inspector-mini-btn insp-grab-btn" data-url="${escapeHtml(req.url)}" data-referer="${escapeHtml(req.referer || '')}" data-ct="${escapeHtml(req.contentType || '')}" data-len="${Number.isFinite(req.contentLength) ? req.contentLength : ''}">Grab</button>
                <button class="inspector-mini-btn insp-copy-btn" data-url="${escapeHtml(req.url)}">Copy</button>
              </div>
            </div>
          `;
        });
      }

      inspectorContent.innerHTML = html;

      inspectorContent.querySelectorAll('.insp-copy-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          navigator.clipboard.writeText(btn.dataset.url || '').then(() => {
            btn.textContent = 'Copied';
            setTimeout(() => { btn.textContent = 'Copy'; }, 1200);
          });
        });
      });

      inspectorContent.querySelectorAll('.insp-dl-frame-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          btn.disabled = true;
          btn.textContent = 'Launching...';
          chrome.runtime.sendMessage({
            action: 'download_page',
            url: btn.dataset.url,
            filename: currentTabTitle,
          }, (response) => {
            btn.disabled = false;
            btn.textContent = response && response.success ? 'Launched!' : 'Send to yt-dlp';
            if (!response || !response.success) {
              showError((response && response.error) || 'Failed to launch yt-dlp.');
            }
          });
        });
      });

      inspectorContent.querySelectorAll('.insp-grab-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          const len = btn.dataset.len ? parseInt(btn.dataset.len, 10) : null;
          chrome.runtime.sendMessage({
            action: 'add_manual_stream',
            tabId: currentTabId,
            url: btn.dataset.url,
            referer: btn.dataset.referer || currentTabUrl,
            contentType: btn.dataset.ct || '',
            contentLength: Number.isFinite(len) ? len : null,
          }, (res) => {
            if (res && res.streams) {
              renderStreams(res.streams);
              btn.textContent = 'Added!';
            }
          });
        });
      });
    });
  }

  function scanPage({ silent = false } = {}) {
    if (!currentTabId || isScanning) return;
    isScanning = true;
    scanBtn.classList.add('scanning');
    if (emptyScanBtn) emptyScanBtn.disabled = true;

    chrome.runtime.sendMessage({ action: 'scan_page', tabId: currentTabId }, (response) => {
      isScanning = false;
      scanBtn.classList.remove('scanning');
      if (emptyScanBtn) emptyScanBtn.disabled = false;

      if (chrome.runtime.lastError) {
        if (!silent) showError(chrome.runtime.lastError.message);
        return;
      }

      if (response && response.success) {
        if (response.streams) {
          renderStreams(response.streams);
        }
        if (!silent) {
          const origText = statusText.textContent;
          if (response.foundCount > 0) {
            statusText.textContent = `Found ${response.foundCount} media URL(s) in page`;
          } else if (response.hasBlobVideo) {
            statusText.textContent = 'MSE blob: player detected — try Play or Page URL';
          } else {
            statusText.textContent = 'No media URLs found in page HTML';
          }
          setTimeout(() => {
            if (
              statusText.textContent.startsWith('Found ') ||
              statusText.textContent.startsWith('No media ') ||
              statusText.textContent.startsWith('MSE blob:')
            ) {
              statusText.textContent = origText;
            }
          }, 3500);
        }
      } else if (!silent && response && response.error) {
        showError(response.error);
      }
    });
  }

  // Function to check native host connection
  function checkNativeHost() {
    statusDot.className = 'status-dot yellow';
    statusText.textContent = 'Connecting to bridge...';

    chrome.runtime.sendNativeMessage('com.stream.loader', { action: 'ping' }, () => {
      const err = chrome.runtime.lastError;
      if (err) {
        statusDot.className = 'status-dot red';
        statusText.textContent = 'Registry bridge not registered';
        console.warn("Connection check failed:", err.message);
      } else {
        statusDot.className = 'status-dot green';
        statusText.textContent = 'Registry bridge ready';
      }
    });
  }

  // Function to load streams from background.js
  function loadStreams() {
    if (!currentTabId) return;

    chrome.runtime.sendMessage({ action: 'get_streams', tabId: currentTabId }, (response) => {
      if (response && response.streams) {
        renderStreams(response.streams);
      }
    });
  }

  // Render list of streams
  function renderStreams(streams) {
    if (!streams || streams.length === 0) {
      emptyState.classList.remove('hidden');
      streamList.classList.add('hidden');
      streamList.innerHTML = '';
      return;
    }

    emptyState.classList.add('hidden');
    streamList.classList.remove('hidden');
    streamList.innerHTML = '';

    // Sort streams by recommendation score (highest first)
    const sorted = [...streams].sort((a, b) => {
      const scoreA = (a.analysis && a.analysis.score) || 0;
      const scoreB = (b.analysis && b.analysis.score) || 0;
      return scoreB - scoreA;
    });

    const topScore = sorted.length > 0 && sorted[0].analysis ? sorted[0].analysis.score : 0;

    sorted.forEach((streamObj, index) => {
      const url = streamObj.url;
      const analysis = streamObj.analysis || {};
      const card = document.createElement('div');
      card.className = 'stream-card';

      const isRecommended =
        analysis.score === topScore &&
        analysis.score >= 50 &&
        analysis.type !== 'ad' &&
        analysis.type !== 'preview';
      if (isRecommended) card.classList.add('is-recommended');
      if (analysis.type === 'ad') card.classList.add('is-ad');
      if (analysis.type === 'preview') card.classList.add('is-preview');
      if (analysis.type === 'subtitle') card.classList.add('is-subtitle');
      if (analysis.isDuplicate) card.classList.add('is-duplicate');

      let domain = 'Unknown Stream';
      try {
        domain = new URL(url).hostname;
      } catch {}

      const defaultFilename = `${currentTabTitle}_${index + 1}`;

      // Build analysis tags HTML
      let tagsHtml = '';

      // Format tag (MP4, WEBM, HLS, DASH, VTT)
      if (analysis.format) {
        tagsHtml += `<span class="stream-tag tag-format">${escapeHtml(analysis.format)}</span>`;
      }

      // Quality badge
      if (analysis.quality) {
        let qualityClass = 'tag-quality-low';
        if (analysis.qualityNum >= 1080) qualityClass = 'tag-quality-high';
        else if (analysis.qualityNum >= 720) qualityClass = 'tag-quality-mid';
        tagsHtml += `<span class="stream-tag ${qualityClass}">${escapeHtml(analysis.quality)}</span>`;
      }

      // Size badge (captured from Content-Range / Content-Length)
      if (analysis.sizeLabel) {
        tagsHtml += `<span class="stream-tag tag-size">${escapeHtml(analysis.sizeLabel)}</span>`;
      }

      // Type tag
      if (analysis.type === 'master') {
        tagsHtml += '<span class="stream-tag tag-master">Master Playlist</span>';
      } else if (analysis.type === 'dash') {
        tagsHtml += '<span class="stream-tag tag-dash">DASH</span>';
      } else if (analysis.type === 'direct') {
        tagsHtml += '<span class="stream-tag tag-direct">Direct Video</span>';
      } else if (analysis.type === 'audio') {
        tagsHtml += '<span class="stream-tag tag-audio">Audio Only</span>';
      } else if (analysis.type === 'preview') {
        tagsHtml += '<span class="stream-tag tag-preview">Preview</span>';
      } else if (analysis.type === 'ad') {
        tagsHtml += '<span class="stream-tag tag-ad">Ad / Tracking</span>';
      } else if (analysis.type === 'subtitle') {
        tagsHtml += '<span class="stream-tag tag-subtitle">Subtitle</span>';
      }

      // Capture source tag (Network vs DOM vs HTML)
      if (streamObj.source) {
        const srcLabel = streamObj.source === 'network' ? 'Network' : (streamObj.source === 'dom' ? 'DOM' : 'HTML');
        tagsHtml += `<span class="stream-tag tag-source">${srcLabel}</span>`;
      }

      if (analysis.isDuplicate) {
        tagsHtml += '<span class="stream-tag tag-duplicate">Duplicate</span>';
      }

      const recommendedStar = isRecommended ? '<span class="recommended-star" title="Recommended Stream">★ </span>' : '';
      const isSub = analysis.type === 'subtitle';
      const isDirect = analysis.type === 'direct' || analysis.type === 'preview';
      const btnText = (isSub || isDirect) ? 'Download' : 'Record';
      const btnIcon = (isSub || isDirect)
        ? `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" width="14" height="14">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
            <polyline points="7 10 12 15 17 10"></polyline>
            <line x1="12" y1="15" x2="12" y2="3"></line>
          </svg>`
        : `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="14" height="14">
            <polygon points="5 3 19 12 5 21 5 3"></polygon>
          </svg>`;

      card.innerHTML = `
        <div class="stream-info">
          <div class="stream-name" title="${escapeHtml(domain)}">${recommendedStar}${escapeHtml(domain)} (Stream ${index + 1})</div>
          <div class="stream-url" title="${escapeHtml(url)}">${escapeHtml(url)}</div>
          ${tagsHtml ? `<div class="stream-tags">${tagsHtml}</div>` : ''}
        </div>
        <div class="stream-settings">
          <div class="form-group">
            <label>Save Filename (Optional)</label>
            <input type="text" class="form-input filename-input" value="${escapeHtml(defaultFilename)}" placeholder="output_name (without extension)">
          </div>
        </div>
        <div class="card-actions">
          <button class="btn btn-primary download-btn">
            ${btnIcon}
            ${btnText}
          </button>
          <button class="btn btn-secondary copy-btn">Copy URL</button>
        </div>
      `;

      // Copy URL Button Click
      const copyBtn = card.querySelector('.copy-btn');
      copyBtn.addEventListener('click', () => {
        navigator.clipboard.writeText(url).then(() => {
          copyBtn.textContent = 'Copied!';
          copyBtn.style.color = '#10b981';
          setTimeout(() => {
            copyBtn.textContent = 'Copy URL';
            copyBtn.style.color = '';
          }, 1500);
        });
      });

      // Record / Download Button Click
      const downloadBtn = card.querySelector('.download-btn');
      downloadBtn.addEventListener('click', () => {
        const filename = card.querySelector('.filename-input').value.trim();
        const output_dir = '';
        const format = 'best';

        downloadBtn.disabled = true;
        downloadBtn.innerHTML = `
          <svg class="animate-spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" width="14" height="14" style="animation: spin 1s linear infinite;">
            <circle cx="12" cy="12" r="10" stroke="rgba(255,255,255,0.2)"></circle>
            <path d="M12 2a10 10 0 0 1 10 10" stroke="#fff"></path>
          </svg>
          ${isSub ? 'Downloading...' : 'Spawning CMD...'}
        `;

        const existingToast = document.querySelector('.toast-msg');
        if (existingToast) existingToast.remove();

        chrome.runtime.sendMessage({
          action: 'download_stream',
          url,
          filename,
          output_dir,
          format,
          kind: isSub ? 'subtitle' : '',
          subtitle_ext: analysis.format === 'SRT' ? 'srt' : 'vtt',
          headers: {
            referer: streamObj.referer,
            userAgent: streamObj.userAgent,
            cookie: streamObj.cookie,
            origin: streamObj.origin
          }
        }, (response) => {
          downloadBtn.disabled = false;
          downloadBtn.innerHTML = `
            ${btnIcon}
            ${btnText}
          `;

          if (response && response.success) {
            const origText = statusText.textContent;
            statusText.textContent = isSub ? 'Subtitle downloaded!' : 'CMD Recorder launched!';
            statusDot.className = 'status-dot green';
            setTimeout(() => {
              statusText.textContent = origText;
            }, 3000);
          } else {
            const errorMsg = (response && response.error) || 'Failed to connect to host. Make sure host is configured.';
            showError(errorMsg);
          }
        });
      });

      streamList.appendChild(card);
    });
  }

  function showError(msg) {
    const existingToast = document.querySelector('.toast-msg');
    if (existingToast) existingToast.remove();

    const toast = document.createElement('div');
    toast.className = 'toast-msg';
    toast.innerHTML = `
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="16" height="16" style="flex-shrink:0;">
        <circle cx="12" cy="12" r="10"></circle>
        <line x1="12" y1="8" x2="12" y2="12"></line>
        <line x1="12" y1="16" x2="12.01" y2="16"></line>
      </svg>
      <div>${escapeHtml(msg)}</div>
    `;

    const header = document.querySelector('header');
    header.insertAdjacentElement('afterend', toast);

    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
});

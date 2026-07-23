document.addEventListener('DOMContentLoaded', async () => {
  const emptyState = document.getElementById('empty-state');
  const streamList = document.getElementById('stream-list');
  const clearBtn = document.getElementById('clear-btn');
  const statusDot = document.getElementById('status-dot');
  const statusText = document.getElementById('status-text');

  let currentTabId = null;
  let currentTabTitle = 'stream';

  // Utility: escape HTML entities to prevent XSS via innerHTML
  function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
  }

  // 1. Get the current active tab details
  const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (activeTab) {
    currentTabId = activeTab.id;
    currentTabTitle = (activeTab.title || 'stream')
      .replace(/[^a-zA-Z0-9\s-_]/g, '') // Sanitize filename
      .trim()
      .replace(/\s+/g, '_'); // Replace spaces with underscores
  }

  // 2. Test Connection to Native Host
  checkNativeHost();

  // 3. Load Captured Streams
  loadStreams();

  // 4. Listen for live updates from background.js
  chrome.runtime.onMessage.addListener((message) => {
    if (message.action === 'streams_updated' && message.tabId === currentTabId) {
      renderStreams(message.streams);
    }
  });

  // 5. Handle Clear Button
  clearBtn.addEventListener('click', () => {
    if (currentTabId) {
      chrome.runtime.sendMessage({ action: 'clear_streams', tabId: currentTabId }, () => {
        renderStreams([]);
      });
    }
  });

  // Function to check native host connection
  function checkNativeHost() {
    statusDot.className = 'status-dot yellow';
    statusText.textContent = 'Connecting to bridge...';

    chrome.runtime.sendNativeMessage('com.stream.loader', { action: 'ping' }, (response) => {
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

    // Find the highest-scoring stream to mark as recommended
    const topScore = sorted.length > 0 && sorted[0].analysis ? sorted[0].analysis.score : 0;

    sorted.forEach((streamObj, index) => {
      const url = streamObj.url;
      const analysis = streamObj.analysis || {};
      const card = document.createElement('div');
      card.className = 'stream-card';

      // Apply card modifier classes based on analysis
      const isRecommended = analysis.score === topScore && analysis.score >= 50 && analysis.type !== 'ad';
      if (isRecommended) card.classList.add('is-recommended');
      if (analysis.type === 'ad') card.classList.add('is-ad');
      if (analysis.type === 'subtitle') card.classList.add('is-subtitle');
      if (analysis.isDuplicate) card.classList.add('is-duplicate');

      // Parse host domain for display
      let domain = 'Unknown Stream';
      try {
        domain = new URL(url).hostname;
      } catch (e) {}

      // Default filename guess (e.g. page title + index)
      const defaultFilename = `${currentTabTitle}_${index + 1}`;

      // Build analysis tags HTML
      let tagsHtml = '';

      // Recommended tag
      if (isRecommended) {
        tagsHtml += '<span class="stream-tag tag-recommended">★ Recommended</span>';
      }

      // Quality badge
      if (analysis.quality) {
        let qualityClass = 'tag-quality-low';
        if (analysis.qualityNum >= 1080) qualityClass = 'tag-quality-high';
        else if (analysis.qualityNum >= 720) qualityClass = 'tag-quality-mid';
        tagsHtml += `<span class="stream-tag ${qualityClass}">${escapeHtml(analysis.quality)}</span>`;
      }

      // Type tag
      if (analysis.type === 'master') {
        tagsHtml += '<span class="stream-tag tag-master">Master Playlist</span>';
      } else if (analysis.type === 'audio') {
        tagsHtml += '<span class="stream-tag tag-audio">Audio Only</span>';
      } else if (analysis.type === 'ad') {
        tagsHtml += '<span class="stream-tag tag-ad">Ad / Tracking</span>';
      } else if (analysis.type === 'subtitle') {
        tagsHtml += '<span class="stream-tag tag-subtitle">Subtitle</span>';
      }

      // Duplicate tag
      if (analysis.isDuplicate) {
        tagsHtml += '<span class="stream-tag tag-duplicate">Duplicate</span>';
      }

      card.innerHTML = `
        <div class="stream-info">
          <div class="stream-name" title="${escapeHtml(domain)}">${escapeHtml(domain)} (Stream ${index + 1})</div>
          <div class="stream-url" title="${escapeHtml(url)}">${escapeHtml(url)}</div>
          ${tagsHtml ? `<div class="stream-tags">${tagsHtml}</div>` : ''}
        </div>
        <div class="stream-settings">
          <div class="form-group">
            <label>Save Filename (Optional)</label>
            <input type="text" class="form-input filename-input" value="${escapeHtml(defaultFilename)}" placeholder="output_name (without extension)">
          </div>
          <div class="form-row">
            <div class="form-group">
              <label>Output Folder (Optional)</label>
              <input type="text" class="form-input path-input" placeholder="Default Downloads folder">
            </div>
            <div class="form-group" style="max-width: 110px;">
              <label>Format</label>
              <select class="form-input format-select">
                <option value="best">Best Quality</option>
                <option value="bestvideo">Video Only</option>
                <option value="bestaudio">Audio Only</option>
              </select>
            </div>
          </div>
        </div>
        <div class="card-actions">
          <button class="btn btn-primary download-btn">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="14" height="14">
              <polygon points="5 3 19 12 5 21 5 3"></polygon>
            </svg>
            Record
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

      // Record Button Click
      const downloadBtn = card.querySelector('.download-btn');
      downloadBtn.addEventListener('click', () => {
        const filename = card.querySelector('.filename-input').value.trim();
        const output_dir = card.querySelector('.path-input').value.trim();
        const format = card.querySelector('.format-select').value;

        // Visual feedback
        downloadBtn.disabled = true;
        downloadBtn.innerHTML = `
          <svg class="animate-spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" width="14" height="14" style="animation: spin 1s linear infinite;">
            <circle cx="12" cy="12" r="10" stroke="rgba(255,255,255,0.2)"></circle>
            <path d="M12 2a10 10 0 0 1 10 10" stroke="#fff"></path>
          </svg>
          Spawning CMD...
        `;

        // Spin animation keyframes are defined in popup.css

        // Remove any existing toast
        const existingToast = document.querySelector('.toast-msg');
        if (existingToast) existingToast.remove();

        chrome.runtime.sendMessage({
          action: 'download_stream',
          url,
          filename,
          output_dir,
          format,
          headers: {
            referer: streamObj.referer,
            userAgent: streamObj.userAgent,
            cookie: streamObj.cookie,
            origin: streamObj.origin
          }
        }, (response) => {
          // Reset button
          downloadBtn.disabled = false;
          downloadBtn.innerHTML = `
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="14" height="14">
              <polygon points="5 3 19 12 5 21 5 3"></polygon>
            </svg>
            Record
          `;

          if (response && response.success) {
            // Show successful launch text
            const origText = statusText.textContent;
            statusText.textContent = 'CMD Recorder launched!';
            statusDot.className = 'status-dot green';
            setTimeout(() => {
              statusText.textContent = origText;
            }, 3000);
          } else {
            // Show error message
            const errorMsg = (response && response.error) || 'Failed to connect to host. Make sure host is configured.';
            showError(errorMsg);
          }
        });
      });

      streamList.appendChild(card);
    });
  }

  function showError(msg) {
    // Remove any existing toast first to prevent stacking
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
      <div>${msg}</div>
    `;
    
    // Insert after header
    const header = document.querySelector('header');
    header.insertAdjacentElement('afterend', toast);
    
    // Auto-scroll to top to see error
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
});

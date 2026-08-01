# m3u8 Grabber

A Chrome Extension that automatically captures `.m3u8` (HLS) stream URLs from any website and sends them to your local [yt-dlp](https://github.com/yt-dlp/yt-dlp) binary for recording — no more manually digging through DevTools Network tabs.

## How It Works

```
┌─────────────────────┐       Native Messaging       ┌──────────────────────┐
│   Chrome Extension  │ ──────────────────────────▶  │   Python Host Script │
│                     │   (secure, no server needed) │                      │
│  • Intercepts .m3u8 │                              │  • Receives URL +    │
│  • Captures headers │                              │    browser headers   │
│  • Analyzes streams │                              │  • Launches yt-dlp   │
│  • Shows popup UI   │                              │    in a new terminal │
└─────────────────────┘                              └──────────────────────┘
```

The extension uses Chrome's [Native Messaging API](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging) — a secure, official bridge that lets the extension talk directly to a local Python script. No background servers, no open ports, no polling.

## Features

- **Automatic Stream Capture** — Detects `.m3u8` URLs from network traffic as you browse. Just play a video.
- **Stream Intelligence** — Analyzes each captured stream and shows visual badges:
  - Quality detection (1080p, 720p, 480p, etc.)
  - Master vs Media playlist classification
  - Smart recommendation (highest-scored stream highlighted)
  - Ad/tracking stream detection (auto-dimmed)
  - Duplicate detection
- **Cloudflare Bypass** — Forwards your browser's exact `Referer`, `User-Agent`, `Cookie`, and `Origin` headers to yt-dlp, and uses `--impersonate chrome` for TLS fingerprint matching.
- **Auto-Update** — Runs `yt-dlp -U` before every download to keep extractors current.
- **One-Click Recording** — Click "Record" and a terminal window pops open showing live download progress. Press `Ctrl+C` to stop cleanly.
- **Session Persistence** — Captured streams survive Chrome's MV3 service worker suspension via `chrome.storage.session`.

## Prerequisites

- [Google Chrome](https://www.google.com/chrome/) (or Chromium-based browser)
- [Python 3](https://www.python.org/downloads/) (any recent version)
- [yt-dlp](https://github.com/yt-dlp/yt-dlp/releases) executable

## Installation

### 1. Clone or Download

```
git clone https://github.com/your-username/stream-loader.git
```

Or download and extract the ZIP.

### 2. Load the Extension

1. Open Chrome and navigate to `chrome://extensions`.
2. Enable **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select the `extension/` folder.
4. Copy the **Extension ID** shown on the card (32-character string).

### 3. Configure the Native Host Manifest

Open `native-host/com.stream.loader.json` and replace `YOUR_EXTENSION_ID_HERE` with your copied Extension ID:

```json
{
  "name": "com.stream.loader",
  "description": "Native Messaging Host for m3u8 Grabber",
  "path": "C:\\full\\path\\to\\stream_loader\\native-host\\host.bat",
  "type": "stdio",
  "allowed_origins": [
    "chrome-extension://YOUR_EXTENSION_ID_HERE/"
  ]
}
```

> **Important:** The `path` field must be an absolute path to `host.bat`.

### 4. Register in Windows Registry

Open a standard Command Prompt and run:

```cmd
REG ADD "HKCU\Software\Google\Chrome\NativeMessagingHosts\com.stream.loader" /ve /t REG_SZ /d "C:\full\path\to\stream_loader\native-host\com.stream.loader.json" /f
```

This writes to your user-level registry (`HKCU`) — no admin privileges required.

### 5. Verify

1. Click the extension icon in Chrome's toolbar.
2. Check the status bar at the bottom:
   - 🟢 **Registry bridge ready** — you're all set.
   - 🔴 **Registry bridge not registered** — double-check steps 4 and 5.

## Usage

1. Navigate to a website with a video stream.
2. Play the video. The extension badge will show a count of captured streams.
3. Click the extension icon to open the popup.
4. Review the detected streams — the best one is marked **★ Recommended**.
5. Optionally set a custom filename and output folder.
6. Click **Record**.
7. A terminal window opens, updates yt-dlp, then starts downloading.
8. Press `Ctrl+C` in the terminal to stop and finalize the recording.


## Uninstall

1. Remove the extension from `chrome://extensions`.
2. Delete the registry key:
   ```cmd
   REG DELETE "HKCU\Software\Google\Chrome\NativeMessagingHosts\com.stream.loader" /f
   ```
3. Delete the project folder.

## License

MIT

# DownloadFlow — Chrome Extension

A beautifully redesigned Chrome downloads page with queue management and auto-start.

## Features

- **Custom downloads page** — replaces `chrome://downloads` with a sleek dark UI
- **Download Queue** — add URLs to a queue; they download sequentially (or N at a time)
- **Auto-start** — when one download finishes, the next in queue starts automatically
- **Drag-to-reorder** — reorder queue items by dragging
- **Real-time progress** — live progress bars, speed, and size tracking
- **Filter & Search** — filter by type (video, audio, image, archive, docs) or search by name
- **Pause / Resume / Cancel** — full download controls
- **Quick popup** — click the toolbar icon to add URLs to queue without opening the full page
- **Settings** — toggle auto-start, notifications, set max concurrent downloads

## Installation (Developer Mode)

1. Open Chrome and navigate to `chrome://extensions`
2. Enable **Developer mode** (top-right toggle)
3. Click **Load unpacked**
4. Select the `downloads-extension` folder
5. Navigate to `chrome://downloads` — you'll see DownloadFlow!

## How Queue Works

1. Paste a URL into the **Queue** panel on the right (or use the popup)
2. Click **+ Add to Queue**
3. The first item starts downloading immediately
4. When it finishes, the next one starts automatically
5. Drag queue items to reorder priority
6. Set **Concurrent downloads** to download 2-3 at once

## File Structure

```
downloads-extension/
├── manifest.json          # Extension config (Manifest V3)
├── icons/                 # Extension icons
├── pages/
│   ├── downloads.html     # Custom downloads page (overrides chrome://downloads)
│   └── popup.html         # Toolbar popup
└── scripts/
    ├── background.js      # Service worker: queue logic, event routing
    └── downloads-page.js  # Downloads page UI logic
```

## Permissions Used

- `downloads` — read/control downloads
- `downloads.ui` — override downloads page
- `storage` — persist queue and settings
- `notifications` — download complete alerts

// DownloadFlow — Background Service Worker
// Handles queue logic, named queues, context menus, and event routing

const QUEUE_KEY         = 'downloadflow_queue';
const QUEUES_KEY        = 'downloadflow_queues';
const SETTINGS_KEY      = 'downloadflow_settings';
const ACTIVE_IDS_KEY    = 'downloadflow_active_ids';
const RULES_KEY         = 'downloadflow_rules';
const WORKSPACE_MAP_KEY = 'downloadflow_workspace_map';

const DEFAULT_NAMED_QUEUES = [
  { id: 'default',  name: 'Default Queue',   paused: false, color: '#4f6ef7' },
  { id: 'priority', name: 'High Priority',   paused: false, color: '#ef4444' },
  { id: 'batch',    name: 'Batch / Offline', paused: true,  color: '#f59e0b' },
];

// Priority levels
const PRIORITY_NORMAL = 0;
const PRIORITY_HIGH   = 1;
const PRIORITY_URGENT = 2;

let queue        = [];   // [{ id, url, filename, addedAt, queueId, priority }]
let namedQueues  = [...DEFAULT_NAMED_QUEUES];
let rules        = [];   // [{ id, match: {domain?,fileExt?}, action: {queueId,priority?} }]
let workspaceMap = {};   // { downloadId: queueId } — persists completed downloads
let settings     = { maxConcurrent: 1, autoStart: true, notifications: true, maxPerDomain: 0 };
let activeIds    = new Set(); // downloadIds WE started
let activeHosts  = new Map(); // downloadId → hostname (for domain throttling)

let initReady = false;
const initPromise = init();

let queueRunning = false;
let queueDirty   = false;

// ─── Helpers ─────────────────────────────────────────────────────────────────
function genId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

// ─── Init ────────────────────────────────────────────────────────────────────
async function init() {
  const data = await chrome.storage.local.get([QUEUE_KEY, QUEUES_KEY, SETTINGS_KEY, ACTIVE_IDS_KEY, RULES_KEY, WORKSPACE_MAP_KEY]);

  // Migrate: ensure every queued item has a stable unique id
  const raw = data[QUEUE_KEY] || [];
  let migrated = false;
  queue = raw.map(item => {
    if (!item.id) { migrated = true; return { ...item, id: genId() }; }
    return item;
  });

  namedQueues = data[QUEUES_KEY] || DEFAULT_NAMED_QUEUES;
  // Migrate: ensure every named queue has a color
  namedQueues = namedQueues.map((q, i) => {
    if (!q.color) {
      const defaults = ['#4f6ef7','#ef4444','#f59e0b','#22c55e','#7c3aed','#06b6d4'];
      return { ...q, color: defaults[i % defaults.length] };
    }
    return q;
  });

  rules        = data[RULES_KEY]         || [];
  workspaceMap = data[WORKSPACE_MAP_KEY] || {};
  settings     = { maxConcurrent: 1, autoStart: true, notifications: true, maxPerDomain: 0,
                   multiThread: false, threadCount: 4,
                   hideShelf: false, interceptAll: true, autoDeleteQueues: false,
                   ...(data[SETTINGS_KEY] || {}) };

  // Apply shelf visibility from stored settings
  chrome.downloads.setUiOptions({ enabled: !settings.hideShelf }).catch(() => {});

  // Restore activeIds but verify each is truly still in_progress so stale
  // IDs from a previous crash don't permanently block the queue.
  const stored = data[ACTIVE_IDS_KEY] || [];
  if (stored.length > 0) {
    const live = await new Promise(res =>
      chrome.downloads.search({ state: 'in_progress' }, res)
    );
    const liveIds = new Set((live || []).map(d => d.id));
    activeIds = new Set(stored.filter(id => liveIds.has(id)));
    await saveActiveIds();
  }

  if (migrated) await saveQueue();

  initReady = true;
  buildContextMenu();
  chrome.alarms.create('df_queue_tick', { periodInMinutes: 0.5 });

  // Pick up any interrupted downloads from Chrome's history and try to
  // resume them. If resume fails they are appended to the queue.
  chrome.downloads.search({ state: 'interrupted', limit: 50 }, async (interrupted) => {
    const candidates = (interrupted || []).filter(d =>
      d.error !== 'USER_CANCELED' &&
      d.url && (d.url.startsWith('http://') || d.url.startsWith('https://')) &&
      !queue.some(qi => qi.url === d.url) &&
      !activeIds.has(d.id)   // not already being tracked
    );
    for (const d of candidates) {
      const resumed = await new Promise(resolve => {
        chrome.downloads.resume(d.id, () => resolve(!chrome.runtime.lastError));
      });
      if (resumed) {
        // Track as active
        activeIds.add(d.id);
        let hostname = '';
        try { hostname = new URL(d.url).hostname; } catch {}
        if (hostname) activeHosts.set(d.id, hostname);
        const item = { id: genId(), url: d.url, filename: null, addedAt: Date.now(), queueId: 'default', priority: 0 };
        await Promise.all([
          saveActiveIds(),
          chrome.storage.local.set({ [`queue_item_${d.id}`]: item }),
        ]);
        notifyPages({ type: 'DOWNLOAD_RESUMED', downloadId: d.id });
      } else {
        // Can't resume — queue for a fresh download if not already present
        queue.push({ id: genId(), url: d.url, filename: null, addedAt: Date.now(), queueId: 'default', priority: 0, retryCount: 0 });
      }
    }
    if (candidates.length > 0) {
      await saveQueue();
      notifyPages({ type: 'QUEUE_UPDATED', queue });
    }
    processQueue();
  });


  // Cleanup orphan queue_item_* storage keys from previous crashes.
  // Done after initReady so it never blocks message handling.
  chrome.storage.local.get(null).then(all => {
    const orphanKeys = Object.keys(all).filter(
      k => k.startsWith('queue_item_') && !activeIds.has(Number(k.replace('queue_item_', '')))
    );
    if (orphanKeys.length > 0) chrome.storage.local.remove(orphanKeys);
  });
}

// ─── Persistence ─────────────────────────────────────────────────────────────
async function saveQueue()       { await chrome.storage.local.set({ [QUEUE_KEY]:         queue        }); }
async function saveNamedQueues() { await chrome.storage.local.set({ [QUEUES_KEY]:        namedQueues  }); }
async function saveActiveIds()   { await chrome.storage.local.set({ [ACTIVE_IDS_KEY]:    [...activeIds]}); }
async function saveRules()       { await chrome.storage.local.set({ [RULES_KEY]:         rules        }); }
async function saveWorkspaceMap(){ await chrome.storage.local.set({ [WORKSPACE_MAP_KEY]: workspaceMap }); }

// ─── Offscreen / multi-thread helpers ───────────────────────────────────────
async function ensureOffscreen() {
  // Chrome 116+ exposes hasDocument(); fall back to try/catch on older versions.
  if (typeof chrome.offscreen?.hasDocument === 'function') {
    if (await chrome.offscreen.hasDocument()) return;
  }
  try {
    await chrome.offscreen.createDocument({
      url:           chrome.runtime.getURL('pages/offscreen.html'),
      reasons:       ['BLOBS'],
      justification: 'Combine parallel download chunks into a Blob for multi-threaded downloading',
    });
  } catch (e) {
    // "Only a single offscreen document" means it already exists — ignore.
    if (!e.message?.toLowerCase().includes('single')) throw e;
  }
}

async function tryMultiThread(url, filename, threadCount) {
  try {
    await ensureOffscreen();
    return await new Promise(resolve => {
      chrome.runtime.sendMessage(
        { type: 'MULTI_THREAD_DOWNLOAD', url, filename, threadCount },
        resolve
      );
    });
  } catch {
    return null; // fall back to normal download
  }
}

// ─── Rule Engine ─────────────────────────────────────────────────────────────
// Returns { queueId, priority } override for a URL based on stored rules.
function applyRules(url) {
  let hostname = '', ext = '';
  try {
    const u = new URL(url);
    hostname = u.hostname.toLowerCase();
    ext = u.pathname.split('.').pop().toLowerCase();
  } catch {}

  for (const rule of rules) {
    const { match, action } = rule;
    const domainMatch = !match.domain  || hostname.includes(match.domain.toLowerCase());
    const extMatch    = !match.fileExt || ext === match.fileExt.toLowerCase().replace(/^\./, '');
    if (domainMatch && extMatch) {
      return { queueId: action.queueId || 'default', priority: action.priority ?? PRIORITY_NORMAL };
    }
  }
  return null;
}

// ─── Context Menu ─────────────────────────────────────────────────────────────
function buildContextMenu() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id:       'df_root',
      title:    'Add to DownloadFlow',
      contexts: ['link', 'video', 'audio', 'image'],
    });
    for (const q of namedQueues) {
      chrome.contextMenus.create({
        id:       `df_q_${q.id}`,
        parentId: 'df_root',
        title:    `${q.paused ? '⏸ ' : '▶ '}${q.name}`,
        contexts: ['link', 'video', 'audio', 'image'],
      });
    }
  });
}

chrome.runtime.onInstalled.addListener(buildContextMenu);
chrome.runtime.onStartup.addListener(buildContextMenu);

chrome.contextMenus.onClicked.addListener(async (info) => {
  const url = info.linkUrl || info.srcUrl || info.pageUrl;
  if (!url || !url.startsWith('http')) return;
  await initPromise;
  const queueId = info.menuItemId.replace('df_q_', '');
  const ruleOverride = applyRules(url);
  queue.push({
    id:       genId(),
    url,
    filename: null,
    addedAt:  Date.now(),
    queueId:  ruleOverride?.queueId  || queueId,
    priority: ruleOverride?.priority ?? PRIORITY_NORMAL,
  });
  await saveQueue();
  notifyPages({ type: 'QUEUE_UPDATED', queue });
  processQueue();
});

// ─── Process queue (mutex-protected loop) ────────────────────────────────────
async function processQueue(force = false) {
  if (!initReady || (!settings.autoStart && !force)) return;

  if (queueRunning) { queueDirty = true; return; }
  queueRunning = true;
  queueDirty   = false;

  try {
    while (queue.length > 0) {
      // Use our own tracked set — immune to Chrome timing ambiguity
      if (activeIds.size >= settings.maxConcurrent) break;

      // Pick the highest-priority non-paused item (PRIORITY_URGENT first)
      const candidates = queue
        .map((item, idx) => ({ item, idx }))
        .filter(({ item }) => {
          const nq = namedQueues.find(q => q.id === (item.queueId || 'default'));
          if (nq && nq.paused) return false;
          // Domain throttling: skip if this hostname already has maxPerDomain active
          if (settings.maxPerDomain > 0) {
            let hostname = '';
            try { hostname = new URL(item.url).hostname; } catch {}
            if (hostname) {
              let domainActive = 0;
              for (const h of activeHosts.values()) { if (h === hostname) domainActive++; }
              if (domainActive >= settings.maxPerDomain) return false;
            }
          }
          return true;
        })
        .sort((a, b) => (b.item.priority || 0) - (a.item.priority || 0));

      if (candidates.length === 0) break;

      const { item, idx } = candidates[0];
      // Sanitize filename: chrome.downloads.download() expects a bare filename
      // (relative to the Downloads folder), never a full absolute path.
      let filename = item.filename || undefined;
      if (filename) {
        filename = filename.replace(/\\/g, '/').split('/').pop() || undefined;
      }
      let downloadId;
      try {
        // Attempt multi-threaded chunked download when the feature is enabled.
        // Falls back to the normal path if the server doesn't support ranges,
        // the file is outside the size window, or a network error occurs.
        if (settings.multiThread && item.url.startsWith('http')) {
          const mt = await tryMultiThread(item.url, filename, settings.threadCount || 4);
          if (mt?.downloadId != null) downloadId = mt.downloadId;
        }

        if (downloadId == null) {
          downloadId = await chrome.downloads.download({
            url:      item.url,
            filename: filename,
            saveAs:   false,
          });
        }
      } catch (err) {
        console.error('Queue download failed:', err);
        // Remove bad item so the queue doesn't stall forever on one broken URL
        queue.splice(idx, 1);
        await saveQueue();
        notifyPages({ type: 'QUEUE_ERROR', item, error: err.message });
        notifyPages({ type: 'QUEUE_UPDATED', queue });
        continue;
      }

      // Confirmed — track it, remove from queue
      activeIds.add(downloadId);
      let hostname = '';
      try { hostname = new URL(item.url).hostname; } catch {}
      if (hostname) activeHosts.set(downloadId, hostname);
      queue.splice(idx, 1);
      await Promise.all([
        saveQueue(),
        saveActiveIds(),
        chrome.storage.local.set({ [`queue_item_${downloadId}`]: item }),
      ]);
      notifyPages({ type: 'QUEUE_UPDATED', queue });
      notifyPages({ type: 'DOWNLOAD_STARTED', downloadId, item });
    }
  } finally {
    queueRunning = false;
    if (queueDirty) processQueue();
  }
}

// ─── Listen for download state changes ───────────────────────────────────────
chrome.downloads.onChanged.addListener(async (delta) => {
  if (!delta.state) return;
  await initPromise;

  const { id, state } = delta;

  if (state.current === 'complete' || state.current === 'interrupted') {
    // Free the slot immediately — before any async storage work
      activeIds.delete(id);
      activeHosts.delete(id);

    const key  = `queue_item_${id}`;
    const data = await chrome.storage.local.get(key);
    if (data[key]) {
      const original     = data[key];
      const itemQueueId  = original.queueId || 'default';
      await chrome.storage.local.remove(key);

      if (state.current === 'interrupted') {
        // USER_CANCELED means the user explicitly deleted/cancelled the download
        // from Chrome's own UI. Do NOT re-queue — respect the user's intent.
        const userCancelled = delta.error?.current === 'USER_CANCELED';

        if (!userCancelled) {
          // First attempt: try to resume the partial download in-place.
          // chrome.downloads.resume() works when the server supports byte-range
          // requests and the partial file still exists on disk.
          const resumed = await new Promise(resolve => {
            chrome.downloads.resume(id, () => {
              resolve(!chrome.runtime.lastError);
            });
          });

          if (resumed) {
            // Resume succeeded — re-track the download as active so the
            // queue slot accounting stays correct.
            activeIds.add(id);
            let hostname = '';
            try { hostname = new URL(original.url).hostname; } catch {}
            if (hostname) activeHosts.set(id, hostname);
            await Promise.all([
              saveActiveIds(),
              chrome.storage.local.set({ [`queue_item_${id}`]: original }),
            ]);
            notifyPages({ type: 'DOWNLOAD_RESUMED', downloadId: id });
          } else {
            // Resume failed — fall back to full re-download via queue.
            const retries = original.retryCount || 0;
            if (retries < 3) {
              queue.unshift({ ...original, id: genId(), retryCount: retries + 1 });
              await saveQueue();
              notifyPages({ type: 'QUEUE_UPDATED', queue });
            } else {
              // Exhausted retries — notify and let the user decide
              if (settings.notifications) {
                chrome.notifications.create(`df_fail_${id}`, {
                  type:    'basic',
                  iconUrl: '../icons/icon48.png',
                  title:   'Download failed after 3 retries',
                  message: original.url,
                });
              }
            }
          }
        }
        notifyPages({ type: 'DOWNLOAD_FAILED', downloadId: id });
      } else {
        // Tag completed download with its workspace (queue it came from)
        workspaceMap[id] = original.queueId || 'default';
        await saveWorkspaceMap();
        notifyPages({ type: 'DOWNLOAD_COMPLETE', downloadId: id, workspaceId: original.queueId || 'default' });
      }

      await saveActiveIds();
      await maybeAutoRemoveQueue(itemQueueId);
    } else {
      await saveActiveIds();
    }
    // Advance the queue — slot is now free
    processQueue();
  }

  notifyPages({ type: 'DOWNLOAD_CHANGED', delta });
});

// ─── Auto-remove empty named queues ─────────────────────────────────────────
// Called after any operation that might empty a queue.
// Never removes 'default'. Checks both pending and still-active items.
async function maybeAutoRemoveQueue(queueId) {
  if (!queueId || queueId === 'default') return;
  if (!namedQueues.find(q => q.id === queueId)) return; // already gone

  // Any pending items still assigned to this queue?
  if (queue.some(item => (item.queueId || 'default') === queueId)) return;

  // Any active downloads still from this queue?
  for (const id of activeIds) {
    const d = await chrome.storage.local.get(`queue_item_${id}`);
    if ((d[`queue_item_${id}`]?.queueId || 'default') === queueId) return;
  }

  // Queue is empty — only auto-delete if the user opted in, otherwise just notify the UI
  if (!settings.autoDeleteQueues) {
    notifyPages({ type: 'QUEUE_EMPTY', queueId });
    return;
  }
  namedQueues = namedQueues.filter(q => q.id !== queueId);
  await saveNamedQueues();
  buildContextMenu();
  notifyPages({ type: 'QUEUES_UPDATED', queues: namedQueues });
}

// ─── Duplicate detection (automatic paths only) ─────────────────────────────
// Returns true if Chrome's download history already has a completed download
// with the same URL, or the same resolved filename AND file size.
// Only used for automatic queue insertion — user-initiated adds always proceed.
async function isDuplicate(url, filename, totalBytes) {
  // Match by URL
  const byUrl = await new Promise(res =>
    chrome.downloads.search({ url, state: 'complete', limit: 1 }, res)
  );
  if (byUrl && byUrl.length > 0) return true;

  // Match by filename + size (catches same file from a different mirror)
  if (filename && totalBytes > 0) {
    const bySize = await new Promise(res =>
      chrome.downloads.search({ state: 'complete', limit: 50 }, res)
    );
    if (bySize) {
      const lowerName = filename.toLowerCase();
      const match = bySize.find(d => {
        const dName = (d.filename || '').replace(/\\/g, '/').split('/').pop().toLowerCase();
        return dName === lowerName && d.fileSize === totalBytes;
      });
      if (match) return true;
    }
  }
  return false;
}

// ─── Alarm heartbeat (MV3 SW keepalive fallback) ──────────────────────────────
// Fires every 30 s. If onChanged was missed because the SW was terminated,
// this ensures the queue advances within at most 30 seconds.
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== 'df_queue_tick') return;
  await initPromise;
  processQueue();
});

chrome.downloads.onCreated.addListener(async (downloadItem) => {
  await initPromise;

  // Blob URLs are our own multi-thread pass-throughs — add to tracking and exit.
  // Never cancel or re-queue them.
  if (downloadItem.url.startsWith('blob:')) {
    if (!activeIds.has(downloadItem.id)) {
      activeIds.add(downloadItem.id);
      await saveActiveIds();
    }
    return;
  }

  notifyPages({ type: 'DOWNLOAD_CREATED', downloadItem });

  // Already tracked by us (started via processQueue) — nothing to do.
  if (activeIds.has(downloadItem.id)) return;

  // If intercept is disabled, just track the ID for slot accounting and exit.
  // Chrome manages the download entirely on its own — we never cancel or re-queue it.
  if (!settings.interceptAll) {
    activeIds.add(downloadItem.id);
    await saveActiveIds();
    return;
  }

  // Duplicate guard: if this URL was already completed, let Chrome handle
  // it normally (the user intentionally re-downloaded via the browser UI).
  // We only block automatic re-queuing of duplicates.
  if (activeIds.size >= settings.maxConcurrent) {
    const filename = (() => {
      if (downloadItem.filename) {
        const base = downloadItem.filename.replace(/\\/g, '/').split('/').pop();
        if (base && base !== 'download' && base !== '') {
          try { return decodeURIComponent(base); } catch { return base; }
        }
      }
      try {
        const p = new URL(downloadItem.url).pathname.split('/').pop();
        if (p) { try { return decodeURIComponent(p); } catch { return p; } }
      } catch {}
      return null;
    })();

    const dup = await isDuplicate(downloadItem.url, filename, downloadItem.fileSize || 0);
    if (dup) {
      // Duplicate — do not queue; let Chrome resume its own download normally.
      return;
    }
    // Over the concurrency limit — cancel the download immediately so the
    // HTTP connection is closed and no server timeout can occur.
    // Capture the filename Chrome already resolved (from Content-Disposition or
    // the URL) before cancelling, so we can reuse it when the slot opens.
    chrome.downloads.cancel(downloadItem.id);

    // downloadItem.filename is the full local path Chrome chose
    // (e.g. C:\Users\...\Downloads\video.mp4). Extract just the basename.
    let suggestedFilename = null;
    if (downloadItem.filename) {
      const base = downloadItem.filename.replace(/\\/g, '/').split('/').pop();
      if (base && base !== 'download' && base !== '') {
        try { suggestedFilename = decodeURIComponent(base); } catch { suggestedFilename = base; }
      }
    }
    // If Chrome hadn't resolved a name yet, derive one from the URL
    if (!suggestedFilename) {
      try {
        const urlPath = new URL(downloadItem.url).pathname.split('/').pop();
        if (urlPath && urlPath !== '') {
          try { suggestedFilename = decodeURIComponent(urlPath); } catch { suggestedFilename = urlPath; }
        }
      } catch {}
    }

    const ruleOverride = applyRules(downloadItem.url);
    queue.push({
      id:       genId(),
      url:      downloadItem.url,
      filename: suggestedFilename,
      addedAt:  Date.now(),
      queueId:  ruleOverride?.queueId  || 'default',
      priority: ruleOverride?.priority ?? PRIORITY_NORMAL,
    });
    await saveQueue();
    notifyPages({ type: 'QUEUE_UPDATED', queue });
  } else {
    // Under the limit — track it so future downloads respect the count.
    activeIds.add(downloadItem.id);
    await saveActiveIds();
  }
});

// ─── Message Handling ─────────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  handleMessage(msg, sendResponse);
  return true; // keep port open for async
});

async function handleMessage(msg, sendResponse) {
  // Wait for init before touching any state
  await initPromise;

  switch (msg.type) {
    case 'GET_QUEUE': {
      // Also report items currently being downloaded from the queue
      const activeList = [];
      for (const id of activeIds) {
        const d = await chrome.storage.local.get(`queue_item_${id}`);
        if (d[`queue_item_${id}`]) activeList.push({ downloadId: id, item: d[`queue_item_${id}`] });
      }
      sendResponse({ queue, active: activeList });
      break;
    }

    case 'ADD_TO_QUEUE': {
      const qId = msg.queueId || 'default';
      const ruleOverride = !msg.queueId ? applyRules(msg.url) : null;
      queue.push({
        id:       genId(),
        url:      msg.url,
        filename: msg.filename || null,
        addedAt:  Date.now(),
        queueId:  ruleOverride?.queueId  || qId,
        priority: ruleOverride?.priority ?? (msg.priority ?? PRIORITY_NORMAL),
      });
      await saveQueue();
      notifyPages({ type: 'QUEUE_UPDATED', queue });
      processQueue();
      sendResponse({ success: true, queue });
      break;
    }

    case 'REMOVE_FROM_QUEUE': {
      const removedItem = queue.find(item => item.id === msg.itemId);
      queue = queue.filter(item => item.id !== msg.itemId);
      await saveQueue();
      notifyPages({ type: 'QUEUE_UPDATED', queue });
      if (removedItem) await maybeAutoRemoveQueue(removedItem.queueId || 'default');
      sendResponse({ success: true, queue });
      break;
    }

    case 'CLEAR_QUEUE': {
      const clearedQueueId = msg.queueId || null;
      if (clearedQueueId) {
        queue = queue.filter(item => (item.queueId || 'default') !== clearedQueueId);
      } else {
        queue = [];
      }
      await saveQueue();
      notifyPages({ type: 'QUEUE_UPDATED', queue });
      if (clearedQueueId) await maybeAutoRemoveQueue(clearedQueueId);
      sendResponse({ success: true });
      break;
    }

    // ── Named queue management ────────────────────────────────────────────────
    case 'GET_QUEUES':
      sendResponse({ queues: namedQueues });
      break;

    case 'ADD_NAMED_QUEUE': {
      const newId = 'q_' + Date.now();
      const colors = ['#4f6ef7','#ef4444','#f59e0b','#22c55e','#7c3aed','#06b6d4'];
      const usedColors = namedQueues.map(q => q.color);
      const nextColor = colors.find(c => !usedColors.includes(c)) || colors[namedQueues.length % colors.length];
      namedQueues.push({ id: newId, name: msg.name || 'New Queue', paused: false, color: msg.color || nextColor });
      await saveNamedQueues();
      buildContextMenu();
      notifyPages({ type: 'QUEUES_UPDATED', queues: namedQueues });
      sendResponse({ success: true, queues: namedQueues });
      break;
    }

    case 'RENAME_QUEUE': {
      const rq = namedQueues.find(q => q.id === msg.queueId);
      if (rq) {
        if (msg.name)  rq.name  = msg.name;
        if (msg.color) rq.color = msg.color;
      }
      await saveNamedQueues();
      buildContextMenu();
      notifyPages({ type: 'QUEUES_UPDATED', queues: namedQueues });
      sendResponse({ success: true });
      break;
    }

    case 'DELETE_QUEUE': {
      // Move orphaned items to default queue instead of deleting them
      queue       = queue.map(item =>
        item.queueId === msg.queueId ? { ...item, queueId: 'default' } : item
      );
      namedQueues = namedQueues.filter(q => q.id !== msg.queueId);
      await saveQueue();
      await saveNamedQueues();
      buildContextMenu();
      notifyPages({ type: 'QUEUES_UPDATED', queues: namedQueues });
      notifyPages({ type: 'QUEUE_UPDATED',  queue });
      sendResponse({ success: true });
      break;
    }

    case 'PAUSE_QUEUE': {
      const pq = namedQueues.find(q => q.id === msg.queueId);
      if (pq) pq.paused = true;
      await saveNamedQueues();
      buildContextMenu();
      notifyPages({ type: 'QUEUES_UPDATED', queues: namedQueues });
      sendResponse({ success: true });
      break;
    }

    case 'RESUME_QUEUE': {
      const rq2 = namedQueues.find(q => q.id === msg.queueId);
      if (rq2) rq2.paused = false;
      await saveNamedQueues();
      buildContextMenu();
      notifyPages({ type: 'QUEUES_UPDATED', queues: namedQueues });
      processQueue();
      sendResponse({ success: true });
      break;
    }

    case 'REORDER_QUEUE': {
      const fromIdx = queue.findIndex(item => item.id === msg.itemId);
      if (fromIdx !== -1) {
        const [moved] = queue.splice(fromIdx, 1);
        queue.splice(msg.to, 0, moved);
        await saveQueue();
        notifyPages({ type: 'QUEUE_UPDATED', queue });
      }
      sendResponse({ success: true, queue });
      break;
    }

    case 'SET_ITEM_PRIORITY': {
      const pi = queue.findIndex(item => item.id === msg.itemId);
      if (pi !== -1) {
        queue[pi].priority = msg.priority ?? PRIORITY_NORMAL;
        await saveQueue();
        notifyPages({ type: 'QUEUE_UPDATED', queue });
      }
      sendResponse({ success: true, queue });
      break;
    }

    case 'MOVE_TO_TOP': {
      const mIdx = queue.findIndex(item => item.id === msg.itemId);
      if (mIdx > 0) {
        const [moved] = queue.splice(mIdx, 1);
        queue.unshift(moved);
        await saveQueue();
        notifyPages({ type: 'QUEUE_UPDATED', queue });
      }
      sendResponse({ success: true, queue });
      break;
    }

    // ── Rules management ──────────────────────────────────────────────────────
    case 'GET_RULES':
      sendResponse({ rules });
      break;

    case 'ADD_RULE': {
      rules.push({ id: genId(), match: msg.match || {}, action: msg.action || { queueId: 'default' } });
      await saveRules();
      notifyPages({ type: 'RULES_UPDATED', rules });
      sendResponse({ success: true, rules });
      break;
    }

    case 'UPDATE_RULE': {
      const ri = rules.findIndex(r => r.id === msg.ruleId);
      if (ri !== -1) rules[ri] = { ...rules[ri], match: msg.match || rules[ri].match, action: msg.action || rules[ri].action };
      await saveRules();
      notifyPages({ type: 'RULES_UPDATED', rules });
      sendResponse({ success: true });
      break;
    }

    case 'DELETE_RULE':
      rules = rules.filter(r => r.id !== msg.ruleId);
      await saveRules();
      notifyPages({ type: 'RULES_UPDATED', rules });
      sendResponse({ success: true });
      break;

    // ── Workspace map ────────────────────────────────────────────────────────
    case 'GET_WORKSPACE_MAP':
      sendResponse({ workspaceMap });
      break;

    case 'ASSIGN_WORKSPACE': {
      workspaceMap[msg.downloadId] = msg.workspaceId;
      await saveWorkspaceMap();
      notifyPages({ type: 'WORKSPACE_MAP_UPDATED', workspaceMap });
      sendResponse({ success: true });
      break;
    }
    case 'GET_DOWNLOADS':
      chrome.downloads.search({ limit: 100, orderBy: ['-startTime'] }, (items) => {
        sendResponse({ downloads: items });
      });
      break;

    case 'PAUSE_DOWNLOAD':
      chrome.downloads.pause(msg.downloadId, () => sendResponse({ success: true }));
      break;

    case 'RESUME_DOWNLOAD':
      chrome.downloads.resume(msg.downloadId, () => sendResponse({ success: true }));
      break;

    case 'CANCEL_DOWNLOAD':
      chrome.downloads.cancel(msg.downloadId, () => sendResponse({ success: true }));
      break;

    case 'OPEN_FILE':
      chrome.downloads.open(msg.downloadId);
      sendResponse({ success: true });
      break;

    case 'SHOW_IN_FOLDER':
      chrome.downloads.show(msg.downloadId);
      sendResponse({ success: true });
      break;

    case 'ERASE_DOWNLOAD':
      chrome.downloads.erase({ id: msg.downloadId }, () => sendResponse({ success: true }));
      break;

    case 'RETRY_DOWNLOAD': {
      const [dl] = await new Promise(r => chrome.downloads.search({ id: msg.downloadId }, r));
      if (dl?.url) {
        queue.unshift({
          id: genId(), url: dl.url, filename: null,
          addedAt: Date.now(), queueId: 'default', priority: PRIORITY_NORMAL,
        });
        await saveQueue();
        notifyPages({ type: 'QUEUE_UPDATED', queue });
        processQueue();
      }
      sendResponse({ success: true });
      break;
    }

    case 'UPDATE_SETTINGS': {
      const incoming = msg.settings || {};
      const prevHideShelf = settings.hideShelf;
      settings = { ...settings, ...incoming };
      await chrome.storage.local.set({ [SETTINGS_KEY]: settings });
      // Apply shelf visibility whenever the setting changes
      if ('hideShelf' in incoming && incoming.hideShelf !== prevHideShelf) {
        chrome.downloads.setUiOptions({ enabled: !settings.hideShelf }).catch(() => {});
      }
      processQueue();
      sendResponse({ success: true, settings });
      break;
    }

    case 'GET_SETTINGS': {
      const s = await chrome.storage.local.get(SETTINGS_KEY);
      sendResponse({ settings: s[SETTINGS_KEY] || {} });
      break;
    }

    case 'PROCESS_QUEUE':
      // Manual trigger when autoStart is off
      if (initReady) await processQueue(true);
      sendResponse({ success: true });
      break;

    default:
      sendResponse({ error: 'Unknown message type' });
  }
}

// ─── Notify all extension pages ──────────────────────────────────────────────
function notifyPages(message) {
  chrome.runtime.sendMessage(message).catch(() => {}); // ignore if no listeners
}

// DownloadFlow — Downloads Page Script

let allDownloads     = [];
let queue            = [];   // pending items
let activeQueueItems = [];   // { downloadId, item } — currently downloading from queue
let allQueues        = [];
let rules            = [];   // auto-routing rules
let workspaceMap     = {};   // downloadId → queueId (persisted completed assignments)
let selectedQueueId  = 'all';
let currentTab       = 'all';
let currentFilter    = 'all';
let workspaceFilter  = 'all'; // workspace (queue) filter for completed downloads
let searchQuery      = '';
let dragSrcIndex     = null;

// speed: id -> { bytes, time, speed (B/s) }
const speedTracker   = new Map();

// ── Helpers ───────────────────────────────────────────────────────────────────

function esc(str) {
  const el = document.createElement('span');
  el.textContent = str;
  return el.innerHTML;
}

function msg(type, extra = {}) {
  return new Promise((res) => {
    const timer = setTimeout(() => res(undefined), 5000); // never hang forever
    chrome.runtime.sendMessage({ type, ...extra }, (response) => {
      clearTimeout(timer);
      void chrome.runtime.lastError;
      res(response);
    });
  });
}

// ── URL parsing & validation ───────────────────────────────────────────────────
function parseUrlInput() {
  const raw   = document.getElementById('queueUrl').value;
  const lines = raw.split(/[\n,]+/).map(s => s.trim()).filter(Boolean);
  const valid = [], invalid = [];
  for (const line of lines) {
    try {
      const u = new URL(line);
      if (u.protocol === 'http:' || u.protocol === 'https:') valid.push(line);
      else invalid.push(line);
    } catch { invalid.push(line); }
  }
  return { valid, invalid };
}

function formatBytes(bytes) {
  if (!bytes || bytes < 0) return '—';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  if (bytes < 1024 * 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + ' MB';
  return (bytes / 1024 / 1024 / 1024).toFixed(2) + ' GB';
}

function formatSpeed(bytesPerSec) {
  if (!bytesPerSec || bytesPerSec <= 0) return '';
  return formatBytes(bytesPerSec) + '/s';
}

function formatEta(bytes, speed) {
  if (!speed || speed <= 0 || !bytes || bytes <= 0) return '';
  const secs = Math.ceil(bytes / speed);
  if (secs < 60)   return secs + 's';
  if (secs < 3600) return Math.floor(secs / 60) + 'm ' + (secs % 60) + 's';
  return Math.floor(secs / 3600) + 'h ' + Math.floor((secs % 3600) / 60) + 'm';
}

function updateSpeeds() {
  const now = Date.now();
  for (const d of allDownloads) {
    if (d.state === 'in_progress' && !d.paused) {
      const prev = speedTracker.get(d.id);
      if (prev) {
        const elapsed = (now - prev.time) / 1000;
        const delta   = d.bytesReceived - prev.bytes;
        const raw     = elapsed > 0 && delta >= 0 ? delta / elapsed : 0;
        const smoothed = raw > 0
          ? raw * 0.3 + (prev.speed || 0) * 0.7
          : (prev.speed || 0) * 0.85;
        speedTracker.set(d.id, { bytes: d.bytesReceived, time: now, speed: smoothed });
      } else {
        speedTracker.set(d.id, { bytes: d.bytesReceived, time: now, speed: 0 });
      }
    } else {
      speedTracker.delete(d.id);
    }
  }
}

// Update only the progress bar, speed text, and filename for active downloads —
// no innerHTML replacement of the whole card, no flash.
function tickProgressBars() {
  const list = document.getElementById('downloadsList');
  for (const d of allDownloads) {
    if (d.state !== 'in_progress') continue;
    const card = list.querySelector(`.download-card[data-id="${d.id}"]`);
    if (!card) continue;

    // Update filename label if Chrome has resolved it and the card still shows
    // the stale URL-derived fallback name.
    const nameEl = card.querySelector('.dl-name');
    if (nameEl) {
      const realName = getFilename(d);
      if (nameEl.textContent !== realName) {
        nameEl.textContent = realName;
        nameEl.title = realName;
      }
    }

    const fill  = card.querySelector('.progress-fill');
    const speed = card.querySelector('.dl-speed');
    if (!fill || !speed) continue;

    const progress  = getProgress(d);
    const size      = formatBytes(d.totalBytes > 0 ? d.totalBytes : d.bytesReceived);
    const received  = formatBytes(d.bytesReceived);
    const pct       = progress >= 0 ? progress + '%' : '';
    const spd       = speedTracker.get(d.id);
    const speedStr  = spd?.speed > 512 ? formatSpeed(spd.speed) : '';
    const remaining = d.totalBytes > 0 ? d.totalBytes - d.bytesReceived : 0;
    const etaStr    = formatEta(remaining, spd?.speed);

    fill.style.width = (progress >= 0 ? progress : 0) + '%';

    const sizeText  = `${received} / ${size}${pct ? ' — ' + pct : ''}`;
    const rateHtml  = speedStr
      ? `<span class="dl-speed-val">↓ ${speedStr}${etaStr ? ' · ' + etaStr + ' left' : ''}</span>`
      : etaStr ? `<span class="dl-eta">⏱ ${etaStr} left</span>` : '';
    speed.innerHTML = `<span>${sizeText}</span>${rateHtml}`;
  }
}

function formatDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) +
    ' ' + d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

function getFileIcon(mime, filename) {
  const ext = (filename || '').split('.').pop().toLowerCase();
  const videoExts = ['mp4','mkv','avi','mov','webm','m4v'];
  const audioExts = ['mp3','flac','wav','ogg','aac','m4a'];
  const imageExts = ['jpg','jpeg','png','gif','webp','svg','ico','bmp'];
  const archiveExts = ['zip','rar','7z','tar','gz','bz2','xz'];
  const docExts = ['pdf','doc','docx','xls','xlsx','ppt','pptx','txt','md'];

  if (videoExts.includes(ext) || (mime && mime.startsWith('video'))) return '📹';
  if (audioExts.includes(ext) || (mime && mime.startsWith('audio'))) return '🎵';
  if (imageExts.includes(ext) || (mime && mime.startsWith('image'))) return '🖼️';
  if (archiveExts.includes(ext)) return '📦';
  if (docExts.includes(ext) || (mime && mime.includes('pdf'))) return '📄';
  return '📎';
}

function getFileCategory(mime, filename) {
  const ext = (filename || '').split('.').pop().toLowerCase();
  const videoExts = ['mp4','mkv','avi','mov','webm','m4v'];
  const audioExts = ['mp3','flac','wav','ogg','aac','m4a'];
  const imageExts = ['jpg','jpeg','png','gif','webp','svg','ico','bmp'];
  const archiveExts = ['zip','rar','7z','tar','gz','bz2','xz'];
  const docExts = ['pdf','doc','docx','xls','xlsx','ppt','pptx','txt','md'];

  if (videoExts.includes(ext) || (mime && mime.startsWith('video'))) return 'video';
  if (audioExts.includes(ext) || (mime && mime.startsWith('audio'))) return 'audio';
  if (imageExts.includes(ext) || (mime && mime.startsWith('image'))) return 'image';
  if (archiveExts.includes(ext)) return 'archive';
  if (docExts.includes(ext) || (mime && mime.includes('pdf'))) return 'doc';
  return 'other';
}

function getStatusClass(state, paused) {
  if (paused) return 'paused';
  return state || 'unknown';
}

function getProgress(item) {
  if (!item.totalBytes || item.totalBytes <= 0) return -1;
  return Math.round((item.bytesReceived / item.totalBytes) * 100);
}

function getFilename(item) {
  // item.filename is the full local path Chrome chose (e.g. C:\Users\...\file.zip).
  // It reflects the real name from Content-Disposition or the URL, including
  // any de-duplication suffix Chrome added (e.g. " (1).zip").
  if (item.filename && item.filename.trim()) {
    const raw = item.filename.replace(/\\/g, '/').split('/').pop();
    if (raw) { try { return decodeURIComponent(raw); } catch { return raw; } }
  }
  // Fall back to URL path, URL-decoded
  try {
    const urlObj = new URL(item.finalUrl || item.url);
    const raw = urlObj.pathname.split('/').pop();
    if (raw) { try { return decodeURIComponent(raw); } catch { return raw; } }
  } catch {}
  return item.url || '—';
}

// ── Render Downloads ──────────────────────────────────────────────────────────

function filterDownloads(downloads) {
  return downloads.filter(d => {
    // Tab filter
    if (currentTab !== 'all') {
      if (currentTab === 'in_progress' && (d.state !== 'in_progress')) return false;
      if (currentTab === 'complete' && d.state !== 'complete') return false;
      if (currentTab === 'interrupted' && d.state !== 'interrupted') return false;
    }
    // Workspace filter (only applies to completed downloads)
    if (workspaceFilter !== 'all' && d.state === 'complete') {
      const ws = workspaceMap[d.id];
      if (ws !== workspaceFilter) return false;
    }
    // Type filter
    if (currentFilter !== 'all') {
      const cat = getFileCategory(d.mime, getFilename(d));
      if (cat !== currentFilter) return false;
    }
    // Search
    if (searchQuery) {
      const name = getFilename(d).toLowerCase();
      const url = (d.url || '').toLowerCase();
      if (!name.includes(searchQuery) && !url.includes(searchQuery)) return false;
    }
    return true;
  });
}

function renderDownloads() {
  const list = document.getElementById('downloadsList');
  const filtered = filterDownloads(allDownloads);

  // Pending queue items to show in the downloads panel.
  // Only include tabs where "queued" makes sense (all / in_progress).
  const showQueued = currentTab === 'all' || currentTab === 'in_progress';
  // Exclude items whose downloadId already exists in allDownloads (they show as in_progress).
  const existingDownloadIds = new Set(allDownloads.map(d => d.id));
  const activeDownloadIds   = new Set(activeQueueItems.map(a => a.downloadId));

  const pendingQueueItems = showQueued ? queue.filter(item => {
    // Check type filter against URL if applicable
    if (currentFilter !== 'all') {
      const cat = getFileCategory(null, item.url);
      if (cat !== currentFilter) return false;
    }
    // Search filter
    if (searchQuery) {
      let label = item.url;
      try { label = new URL(item.url).pathname.split('/').pop() || item.url; } catch {}
      if (!label.toLowerCase().includes(searchQuery) && !item.url.toLowerCase().includes(searchQuery)) return false;
    }
    return true;
  }) : [];

  if (filtered.length === 0 && pendingQueueItems.length === 0) {
    const hasAnythingQueued = queue.length > 0 || activeQueueItems.length > 0;
    list.innerHTML = `
      <div class="empty-state">
        <div class="big">⬇️</div>
        <p>${hasAnythingQueued
          ? 'No completed downloads yet.<br/>Queue is running — items will appear here as they download.'
          : 'No downloads yet.<br/>Files you download will appear here.'}
        </p>
      </div>`;
    return;
  }

  // Build queued-item cards
  const queuedHtml = pendingQueueItems.map((item, i) => {
    let label = item.url;
    try { label = new URL(item.url).pathname.split('/').pop() || item.url; } catch {}
    try { label = decodeURIComponent(label); } catch {}
    const icon  = getFileIcon(null, item.url);
    const q     = allQueues.find(q => q.id === (item.queueId || 'default'));
    const qName = q?.name || 'Default Queue';
    const qColor = q?.color || '#4f6ef7';
    const priHtml = item.priority === 2
      ? `<span class="priority-badge urgent">🔴 Urgent</span>`
      : item.priority === 1
        ? `<span class="priority-badge high">🟡 High</span>`
        : '';
    return `
      <div class="download-card queued" data-queue-item-id="${item.id}">
        <div class="file-icon">${icon}</div>
        <div class="dl-info">
          <div class="dl-name" title="${esc(item.url)}">${esc(label)}</div>
          <div class="dl-meta">
            <span class="dl-status-tag status-queued">queued</span>
            <span class="dl-queue-label" style="border-left:2px solid ${qColor};padding-left:5px">${esc(qName)}</span>
            ${priHtml}
          </div>
        </div>
        <div class="dl-actions">
          <button class="icon-btn danger" data-action="dequeue" data-queue-item-id="${item.id}" data-tip="Remove from queue">✕</button>
        </div>
      </div>`;
  }).join('');

  const downloadsHtml = filtered.map(d => {
    const name = getFilename(d);
    const icon = getFileIcon(d.mime, name);
    const statusClass = getStatusClass(d.state, d.paused);
    const progress = getProgress(d);
    const size = formatBytes(d.totalBytes > 0 ? d.totalBytes : d.bytesReceived);
    const received = d.state === 'in_progress' ? formatBytes(d.bytesReceived) : '';
    const date = formatDate(d.startTime);
    const pct = progress >= 0 ? progress + '%' : '';
    const spd  = speedTracker.get(d.id);
    const speedStr = spd?.speed > 512 ? formatSpeed(spd.speed) : '';
    const remaining = d.totalBytes > 0 ? d.totalBytes - d.bytesReceived : 0;
    const etaStr   = formatEta(remaining, spd?.speed);

    const progressBar = d.state === 'in_progress' ? `
      <div class="progress-bar">
        <div class="progress-fill" style="width:${progress >= 0 ? progress : 0}%"></div>
      </div>
      <div class="dl-speed">
        <span>${received} / ${size}${pct ? ' — ' + pct : ''}</span>
        ${speedStr
          ? `<span class="dl-speed-val">↓ ${speedStr}${etaStr ? ' · ' + etaStr + ' left' : ''}</span>`
          : etaStr ? `<span class="dl-eta">⏱ ${etaStr} left</span>` : ''}
      </div>
    ` : '';

    // Workspace badge for completed downloads
    const wsId   = workspaceMap[d.id];
    const wsQ    = wsId ? allQueues.find(q => q.id === wsId) : null;
    const wsBadge = wsQ
      ? `<span class="workspace-badge" style="background:${wsQ.color}22;color:${wsQ.color}">${esc(wsQ.name)}</span>`
      : '';

    const actions = buildActions(d);

    return `
      <div class="download-card ${statusClass}" data-id="${d.id}">
        <div class="file-icon">${icon}</div>
        <div class="dl-info">
          <div class="dl-name" title="${esc(name)}">${esc(name)}</div>
          <div class="dl-meta">
            <span class="dl-status-tag status-${statusClass}">${d.paused ? 'paused' : d.state}</span>
            <span>${size !== '—' ? size : ''}</span>
            <span>${date}</span>
            ${wsBadge}
          </div>
          ${progressBar}
        </div>
        <div class="dl-actions">${actions}</div>
      </div>`;
  }).join('');

  list.innerHTML = queuedHtml + downloadsHtml;
  // Attach action listeners
  list.querySelectorAll('[data-action]').forEach(btn => {
    btn.addEventListener('click', e => {
      if (btn.dataset.action === 'dequeue') {
        const itemId = btn.dataset.queueItemId;
        msg('REMOVE_FROM_QUEUE', { itemId }).then(res => {
          queue = res?.queue || queue.filter(i => i.id !== itemId);
          renderDownloads();
          renderQueue();
          renderQueues();
        });
      } else {
        handleAction(e);
      }
    });
  });

  // Right-click context menu on each card
  list.querySelectorAll('.download-card').forEach(card => {
    card.addEventListener('contextmenu', e => {
      e.preventDefault();
      const id = parseInt(card.dataset.id);
      const d  = allDownloads.find(x => x.id === id);
      if (d) showCtxMenu(e, d);
    });
  });
}

// ── Context Menu ──────────────────────────────────────────────────────────────

const ctxMenu = document.getElementById('ctxMenu');
let ctxDownload = null; // download item currently targeted

function showCtxMenu(e, d) {
  ctxDownload = d;

  // Title
  const name = getFilename(d);
  document.getElementById('ctxTitle').textContent = name.length > 28 ? name.slice(0, 26) + '…' : name;

  // Populate queue submenu from current allQueues
  const qList = document.getElementById('ctxQueueList');
  qList.innerHTML = allQueues.map(q => `
    <button class="ctx-item ctx-q-item" data-qid="${q.id}">
      <span class="ctx-icon">${q.paused ? '⏸' : '▶'}</span>${esc(q.name)}
    </button>`).join('');
  qList.querySelectorAll('.ctx-q-item').forEach(btn => {
    btn.addEventListener('click', async () => {
      hideCtxMenu();
      await msg('ADD_TO_QUEUE', { url: d.url, filename: null, queueId: btn.dataset.qid });
      const res = await msg('GET_QUEUE');
      queue = res?.queue || queue;
      renderQueue();
      renderQueues();
    });
  });

  // Show / hide action items based on download state
  document.getElementById('ctxOpen').style.display   = d.state === 'complete'               ? '' : 'none';
  document.getElementById('ctxShow').style.display   = d.state === 'complete'               ? '' : 'none';
  document.getElementById('ctxPause').style.display  = (d.state === 'in_progress' && !d.paused) ? '' : 'none';
  document.getElementById('ctxResume').style.display = d.paused                             ? '' : 'none';
  document.getElementById('ctxCancel').style.display = d.state === 'in_progress'            ? '' : 'none';
  document.getElementById('ctxRetry').style.display  = d.state === 'interrupted'            ? '' : 'none';

  // Position: flip left/up if near edges
  const menuW = 210, menuH = 300;
  let x = e.clientX, y = e.clientY;
  if (x + menuW > window.innerWidth)  x = e.clientX - menuW;
  if (y + menuH > window.innerHeight) y = e.clientY - menuH;

  ctxMenu.style.left = x + 'px';
  ctxMenu.style.top  = y + 'px';
  ctxMenu.classList.add('visible');
}

function hideCtxMenu() {
  ctxMenu.classList.remove('visible');
  ctxDownload = null;
}

// Wire static context menu buttons
document.getElementById('ctxOpen').addEventListener('click', () => {
  if (ctxDownload) chrome.downloads.open(ctxDownload.id);
  hideCtxMenu();
});
document.getElementById('ctxShow').addEventListener('click', () => {
  if (ctxDownload) chrome.downloads.show(ctxDownload.id);
  hideCtxMenu();
});
document.getElementById('ctxCopyUrl').addEventListener('click', () => {
  if (ctxDownload) navigator.clipboard.writeText(ctxDownload.url);
  hideCtxMenu();
});
document.getElementById('ctxPause').addEventListener('click', async () => {
  if (ctxDownload) await new Promise(r => chrome.downloads.pause(ctxDownload.id, r));
  hideCtxMenu(); await loadDownloads();
});
document.getElementById('ctxResume').addEventListener('click', async () => {
  if (ctxDownload) await new Promise(r => chrome.downloads.resume(ctxDownload.id, r));
  hideCtxMenu(); await loadDownloads();
});
document.getElementById('ctxCancel').addEventListener('click', async () => {
  if (ctxDownload) await new Promise(r => chrome.downloads.cancel(ctxDownload.id, r));
  hideCtxMenu(); await loadDownloads();
});
document.getElementById('ctxRetry').addEventListener('click', async () => {
  if (ctxDownload) await msg('RETRY_DOWNLOAD', { downloadId: ctxDownload.id });
  hideCtxMenu(); await loadDownloads();
});
document.getElementById('ctxErase').addEventListener('click', async () => {
  if (ctxDownload) {
    await new Promise(r => chrome.downloads.erase({ id: ctxDownload.id }, r));
    allDownloads = allDownloads.filter(d => d.id !== ctxDownload.id);
    renderDownloads(); updateStats();
  }
  hideCtxMenu();
});

// Dismiss on click outside or Escape
document.addEventListener('click', e => {
  if (!ctxMenu.contains(e.target)) hideCtxMenu();
});
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') hideCtxMenu();
});

// ── Build action buttons ───────────────────────────────────────────────────────

function buildActions(d) {
  const id = d.id;
  const btns = [];

  if (d.state === 'in_progress' && !d.paused) {
    btns.push(`<button class="icon-btn" data-action="pause" data-id="${id}" data-tip="Pause">⏸</button>`);
  }
  if (d.paused) {
    btns.push(`<button class="icon-btn success" data-action="resume" data-id="${id}" data-tip="Resume">▶️</button>`);
  }
  if (d.state === 'in_progress') {
    btns.push(`<button class="icon-btn danger" data-action="cancel" data-id="${id}" data-tip="Cancel">✕</button>`);
  }
  if (d.state === 'complete') {
    btns.push(`<button class="icon-btn" data-action="open" data-id="${id}" data-tip="Open file">📂</button>`);
    btns.push(`<button class="icon-btn" data-action="show" data-id="${id}" data-tip="Show in folder">🗂</button>`);
  }
  if (d.state === 'interrupted') {
    btns.push(`<button class="icon-btn success" data-action="retry" data-id="${id}" data-tip="Retry">↩</button>`);
  }
  btns.push(`<button class="icon-btn danger" data-action="erase" data-id="${id}" data-tip="Remove from list">🗑</button>`);

  return btns.join('');
}

async function handleAction(e) {
  const btn = e.currentTarget;
  const action = btn.dataset.action;
  const id = parseInt(btn.dataset.id);

  switch (action) {
    case 'pause':  await new Promise(r => chrome.downloads.pause(id, r));  break;
    case 'resume': await new Promise(r => chrome.downloads.resume(id, r)); break;
    case 'cancel': await new Promise(r => chrome.downloads.cancel(id, r)); break;
    case 'open':   chrome.downloads.open(id); break;
    case 'show':   chrome.downloads.show(id); break;
    case 'retry':  await msg('RETRY_DOWNLOAD', { downloadId: id });        break;
    case 'erase':
      await new Promise(r => chrome.downloads.erase({ id }, r));
      allDownloads = allDownloads.filter(d => d.id !== id);
      renderDownloads();
      updateStats();
      break;
  }
  await loadDownloads();
}

// ── Named Queue Tabs ──────────────────────────────────────────────────────────

function renderQueues() {
  const tabsEl = document.getElementById('queueTabs');
  const sel    = document.getElementById('queueSelector');

  const tabs = [{ id: 'all', name: 'All Queues', paused: false, color: null }, ...allQueues];

  tabsEl.innerHTML = tabs.map(q => {
    const count = q.id === 'all'
      ? queue.length
      : queue.filter(item => (item.queueId || 'default') === q.id).length;
    const dot = q.color
      ? `<span class="q-color-dot" style="background:${q.color}"></span>`
      : '';
    return `
      <button class="queue-tab${selectedQueueId === q.id ? ' active' : ''}${q.paused ? ' paused' : ''}"
              data-qid="${q.id}"${q.color ? ` style="border-left:2px solid ${q.color}30"` : ''}>
        ${dot}${esc(q.name)}<span class="q-count">${count}</span>
      </button>`;
  }).join('');

  tabsEl.querySelectorAll('.queue-tab').forEach(btn => {
    btn.addEventListener('click', () => {
      selectedQueueId = btn.dataset.qid;
      renderQueues();
      renderQueue();
      renderQueueToolbar();
    });
  });

  // Populate queue selector in add form
  if (sel) {
    const prev = sel.value;
    sel.innerHTML = allQueues.map(q =>
      `<option value="${q.id}">${q.paused ? '⏸ ' : ''}${esc(q.name)}</option>`
    ).join('');
    if (prev && allQueues.find(q => q.id === prev)) sel.value = prev;
  }

  // Populate rule form queue selector
  const ruleFormQ = document.getElementById('ruleFormQueue');
  if (ruleFormQ) {
    ruleFormQ.innerHTML = allQueues.map(q =>
      `<option value="${q.id}">${esc(q.name)}</option>`
    ).join('');
  }

  // Update workspace filter dropdown
  const wsFilter = document.getElementById('workspaceFilter');
  if (wsFilter) {
    const prev = wsFilter.value;
    wsFilter.innerHTML = '<option value="all">All files</option>' +
      allQueues.map(q => `<option value="${q.id}">${esc(q.name)}</option>`).join('');
    if (prev && (prev === 'all' || allQueues.find(q => q.id === prev))) wsFilter.value = prev;
  }
}

function renderQueueToolbar() {
  const tb = document.getElementById('queueToolbar');

  if (selectedQueueId === 'all') {
    tb.innerHTML = `
      <span class="queue-toolbar-name">All Queues</span>
      <button class="btn danger" id="tbClearAll" style="font-size:10px;padding:3px 8px">Clear all</button>`;
    tb.querySelector('#tbClearAll').addEventListener('click', async () => {
      if (!confirm('Clear ALL queue items?')) return;
      await msg('CLEAR_QUEUE', {});
      queue = [];
      renderQueue();
      renderQueues();
    });
    return;
  }

  const q = allQueues.find(q => q.id === selectedQueueId);
  if (!q) return;

  const isDefault = q.id === 'default';
  const colorDot = q.color ? `<span class="q-color-dot" style="background:${q.color};margin-right:4px"></span>` : '';
  tb.innerHTML = `
    <span class="queue-toolbar-name">${colorDot}${esc(q.name)}</span>
    <span class="q-badge ${q.paused ? 'paused' : 'running'}">${q.paused ? 'paused' : 'running'}</span>
    ${q.paused
      ? `<button class="icon-btn success" data-tip="Start queue" id="tbResume">▶</button>`
      : `<button class="icon-btn"         data-tip="Pause queue" id="tbPause">⏸</button>`}
    <button class="icon-btn" data-tip="Rename / color" id="tbRename">✏</button>
    <button class="icon-btn danger" data-tip="Clear items" id="tbClear">🗑</button>
    ${!isDefault ? `<button class="icon-btn danger" data-tip="Delete queue" id="tbDelete">✕</button>` : ''}`;

  tb.querySelector('#tbPause')?.addEventListener('click', async () => {
    await msg('PAUSE_QUEUE', { queueId: q.id });
  });
  tb.querySelector('#tbResume')?.addEventListener('click', async () => {
    await msg('RESUME_QUEUE', { queueId: q.id });
  });
  tb.querySelector('#tbRename')?.addEventListener('click', async () => {
    const name = prompt('Rename queue:', q.name);
    if (!name || !name.trim()) return;
    const colors = ['#4f6ef7','#ef4444','#f59e0b','#22c55e','#7c3aed','#06b6d4'];
    let color = q.color || colors[0];
    // Show a color picker via a small confirm dialog
    const pick = prompt(
      `Color for "${name.trim()}"?\n\nPaste a hex color (e.g. #4f6ef7) or leave blank to keep current:`,
      q.color || ''
    );
    if (pick !== null && pick.trim().match(/^#[0-9a-fA-F]{3,6}$/)) color = pick.trim();
    await msg('RENAME_QUEUE', { queueId: q.id, name: name.trim(), color });
  });
  tb.querySelector('#tbClear')?.addEventListener('click', async () => {
    if (!confirm(`Clear all items from "${q.name}"?`)) return;
    await msg('CLEAR_QUEUE', { queueId: q.id });
    queue = queue.filter(item => (item.queueId || 'default') !== q.id);
    renderQueue();
    renderQueues();
  });
  tb.querySelector('#tbDelete')?.addEventListener('click', async () => {
    if (!confirm(`Delete "${q.name}"? Its items will move to Default Queue.`)) return;
    await msg('DELETE_QUEUE', { queueId: q.id });
    selectedQueueId = 'all';
  });
}

// ── Render Queue ───────────────────────────────────────────────────────────────

function renderQueue() {
  const list  = document.getElementById('queueList');
  const empty = document.getElementById('queueEmpty');

  // Filter to selected queue tab (or all)
  const visible = selectedQueueId === 'all'
    ? queue
    : queue.filter(item => (item.queueId || 'default') === selectedQueueId);

  // Active (downloading now) items to show at top
  const activeVisible = selectedQueueId === 'all'
    ? activeQueueItems
    : activeQueueItems.filter(a => (a.item.queueId || 'default') === selectedQueueId);

  if (visible.length === 0 && activeVisible.length === 0) {
    empty.style.display = 'block';
    list.innerHTML = '';
    list.appendChild(empty);
    updateStats();
    return;
  }

  empty.style.display = 'none';

  // Render active items first
  const activeHtml = activeVisible.map(({ downloadId, item }) => {
    let label = item.url;
    try { label = new URL(item.url).pathname.split('/').pop() || item.url; } catch {}
    const qName = allQueues.find(q => q.id === (item.queueId || 'default'))?.name || 'Default Queue';
    // Find progress from allDownloads
    const dl = allDownloads.find(d => d.id === downloadId);
    const pct = dl && dl.totalBytes > 0 ? Math.round((dl.bytesReceived / dl.totalBytes) * 100) : -1;
    return `
      <div class="queue-item active-item" data-id="${downloadId}">
        <span class="queue-num">↓</span>
        <div class="queue-info">
          <div class="queue-url" title="${esc(item.url)}">${esc(label)}</div>
          <div class="active-item-meta">
            ${selectedQueueId === 'all' ? `<span class="q-label">${esc(qName)}</span>` : ''}
            <span class="active-badge">downloading</span>
            ${pct >= 0 ? `<span class="active-pct">${pct}%</span>` : ''}
          </div>
          ${pct >= 0 ? `<div class="queue-progress"><div class="queue-progress-fill" style="width:${pct}%"></div></div>` : ''}
        </div>
      </div>`;
  }).join('');

  const pendingHtml = visible.map((item, visIdx) => {
    let label = item.url;
    try { label = new URL(item.url).pathname.split('/').pop() || item.url; } catch {}
    const q     = allQueues.find(q => q.id === (item.queueId || 'default'));
    const qName  = q?.name  || 'Default Queue';
    const qColor = q?.color || '#636880';
    const priHtml = item.priority === 2
      ? `<span class="priority-badge urgent">🔴 Urgent</span>`
      : item.priority === 1
        ? `<span class="priority-badge high">🟡 High</span>`
        : '';

    return `
      <div class="queue-item" draggable="true"
           data-item-id="${item.id}"
           data-vis-idx="${visIdx}">
        <span class="queue-num">${visIdx + 1}</span>
        <span class="q-color-dot" style="background:${qColor};flex-shrink:0"></span>
        <div class="queue-info">
          <div class="queue-url" title="${esc(item.url)}">${esc(label)}</div>
          <div style="display:flex;gap:5px;align-items:center;margin-top:2px;flex-wrap:wrap">
            ${item.filename ? `<div class="queue-fname">→ ${esc(item.filename)}</div>` : ''}
            ${selectedQueueId === 'all' ? `<span class="q-label">${esc(qName)}</span>` : ''}
            ${priHtml}
          </div>
        </div>
        <div style="display:flex;gap:3px;align-items:center">
          ${visIdx > 0 ? `<button class="queue-top" data-item-id="${item.id}" title="Move to top">↑</button>` : ''}
          <button class="queue-remove" data-item-id="${item.id}">✕</button>
        </div>
      </div>`;
  }).join('');

  list.innerHTML = activeHtml + pendingHtml;

  list.querySelectorAll('.queue-remove').forEach(btn => {
    btn.addEventListener('click', async () => {
      const itemId = btn.dataset.itemId;
      const res = await msg('REMOVE_FROM_QUEUE', { itemId });
      queue = res?.queue || queue.filter(i => i.id !== itemId);
      renderQueue();
      renderQueues();
    });
  });

  list.querySelectorAll('.queue-item[draggable]').forEach(el => {
    const itemId = el.dataset.itemId;
    const visIdx = parseInt(el.dataset.visIdx);
    el.addEventListener('dragstart', e => {
      dragSrcIndex = itemId;
      el.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
    });
    el.addEventListener('dragover', e => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      document.querySelectorAll('.queue-item').forEach(x => x.classList.remove('drag-over'));
      el.classList.add('drag-over');
    });
    el.addEventListener('drop', async e => {
      e.preventDefault();
      const visibleQueue = selectedQueueId === 'all'
        ? queue
        : queue.filter(item => (item.queueId || 'default') === selectedQueueId);
      const targetItem = visibleQueue[visIdx];
      if (!dragSrcIndex || !targetItem || dragSrcIndex === targetItem.id) return;
      const toRealIdx = queue.findIndex(i => i.id === targetItem.id);
      if (toRealIdx === -1) return;
      await msg('REORDER_QUEUE', { itemId: dragSrcIndex, to: toRealIdx });
      const fromRealIdx = queue.findIndex(i => i.id === dragSrcIndex);
      if (fromRealIdx !== -1) {
        const [moved] = queue.splice(fromRealIdx, 1);
        queue.splice(toRealIdx, 0, moved);
      }
      dragSrcIndex = null;
      renderQueue();
    });
    el.addEventListener('dragend', () => {
      dragSrcIndex = null;
      document.querySelectorAll('.queue-item').forEach(x => {
        x.classList.remove('dragging', 'drag-over');
      });
    });
  });

  list.querySelectorAll('.queue-top').forEach(btn => {
    btn.addEventListener('click', async () => {
      const itemId = btn.dataset.itemId;
      const res = await msg('MOVE_TO_TOP', { itemId });
      queue = res?.queue || queue;
      renderQueue();
    });
  });

  updateStats();
}

// ── Stats ─────────────────────────────────────────────────────────────────────

function updateStats() {
  const active = allDownloads.filter(d => d.state === 'in_progress').length;
  document.getElementById('statTotal').textContent = allDownloads.length;
  document.getElementById('statActive').textContent = active;
  document.getElementById('statQueued').textContent = queue.length + activeQueueItems.length;
  document.getElementById('activeCount').textContent = active;
}

async function loadRules() {
  const res = await msg('GET_RULES');
  rules = res?.rules || [];
  renderRules();
}

function renderRules() {
  const container = document.getElementById('rulesList');
  if (!container) return;
  if (rules.length === 0) {
    container.innerHTML = '<div class="rules-empty">No rules yet — downloads go to Default</div>';
    return;
  }
  container.innerHTML = rules.map(r => {
    const matchParts = [];
    if (r.match?.domain)  matchParts.push(`<strong>${esc(r.match.domain)}</strong>`);
    if (r.match?.fileExt) matchParts.push(`.<strong>${esc(r.match.fileExt)}</strong>`);
    const matchStr = matchParts.length ? matchParts.join(' + ') : '<em>all</em>';
    const target = allQueues.find(q => q.id === r.action?.queueId);
    const priLabel = r.action?.priority === 2 ? ' 🔴' : r.action?.priority === 1 ? ' 🟡' : '';
    return `
      <div class="rule-item">
        <span class="rule-match">${matchStr}</span>
        <span class="rule-arrow">→</span>
        <span class="rule-target" style="color:${target?.color || '#4f6ef7'}">${esc(target?.name || 'Default')}${priLabel}</span>
        <button class="rule-delete" data-rule-id="${r.id}">✕</button>
      </div>`;
  }).join('');
  container.querySelectorAll('.rule-delete').forEach(btn => {
    btn.addEventListener('click', async () => {
      await msg('DELETE_RULE', { ruleId: btn.dataset.ruleId });
      rules = rules.filter(r => r.id !== btn.dataset.ruleId);
      renderRules();
    });
  });
}

async function loadWorkspaceMap() {
  const res = await msg('GET_WORKSPACE_MAP');
  workspaceMap = res?.workspaceMap || {};
}

// ─── Load data ─────────────────────────────────────────────────────────────────

// The downloads page is a privileged extension page — it can call
// chrome.downloads.* directly without round-tripping through the SW.
function searchDownloads() {
  return new Promise(resolve =>
    chrome.downloads.search({ limit: 200, orderBy: ['-startTime'] }, resolve)
  );
}

async function loadDownloads() {
  allDownloads = await searchDownloads();
  updateSpeeds();
  renderDownloads();
  updateStats();
}

async function loadQueue() {
  const res = await msg('GET_QUEUE');
  queue            = res?.queue  || [];
  activeQueueItems = res?.active || [];
  renderDownloads(); // queued items appear in the downloads panel
  renderQueue();
  renderQueues();
}

async function loadQueues() {
  const res = await msg('GET_QUEUES');
  allQueues = res?.queues || [];
  renderQueues();
  renderQueueToolbar();
}

// ── Settings ──────────────────────────────────────────────────────────────────

async function loadSettings() {
  const res = await msg('GET_SETTINGS');
  const s = res?.settings || {};

  const autoStart  = document.getElementById('autoStartToggle');
  const notifyT    = document.getElementById('notifyToggle');
  const concSelect = document.getElementById('concurrentSelect');
  const domainSel  = document.getElementById('maxPerDomainSelect');

  if (s.autoStart === false) autoStart.classList.remove('on');
  if (s.notifications === false) notifyT.classList.remove('on');
  if (s.maxConcurrent) concSelect.value = String(s.maxConcurrent);
  if (s.maxPerDomain !== undefined && domainSel) domainSel.value = String(s.maxPerDomain);

  const mtToggle      = document.getElementById('multiThreadToggle');
  const threadSel     = document.getElementById('threadCountSelect');
  const threadRow     = document.getElementById('threadCountRow');
  if (s.multiThread) mtToggle.classList.add('on');
  if (s.threadCount) threadSel.value = String(s.threadCount);
  if (threadRow) threadRow.style.display = s.multiThread ? '' : 'none';

  const hideShelfT       = document.getElementById('hideShelfToggle');
  const interceptAllT    = document.getElementById('interceptAllToggle');
  const autoDeleteQueuesT = document.getElementById('autoDeleteQueuesToggle');
  if (s.hideShelf)                    hideShelfT.classList.add('on');
  if (s.interceptAll === false)       interceptAllT.classList.remove('on');
  if (s.autoDeleteQueues)             autoDeleteQueuesT.classList.add('on');
}

async function saveSettings() {
  const autoStart    = document.getElementById('autoStartToggle').classList.contains('on');
  const notifications = document.getElementById('notifyToggle').classList.contains('on');
  const maxConcurrent = parseInt(document.getElementById('concurrentSelect').value);
  const maxPerDomain  = parseInt(document.getElementById('maxPerDomainSelect').value || '0');
  const multiThread   = document.getElementById('multiThreadToggle').classList.contains('on');
  const threadCount   = parseInt(document.getElementById('threadCountSelect').value || '4');
  const hideShelf        = document.getElementById('hideShelfToggle').classList.contains('on');
  const interceptAll     = document.getElementById('interceptAllToggle').classList.contains('on');
  const autoDeleteQueues = document.getElementById('autoDeleteQueuesToggle').classList.contains('on');
  await msg('UPDATE_SETTINGS', { settings: { autoStart, notifications, maxConcurrent, maxPerDomain, multiThread, threadCount, hideShelf, interceptAll, autoDeleteQueues } });
}

// ── Event Wiring ──────────────────────────────────────────────────────────────

document.addEventListener('DOMContentLoaded', async () => {
  // Wire all listeners first (sync) — UI is interactive immediately,
  // regardless of whether the service worker is ready.

  // Tabs
  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      currentTab = btn.dataset.tab;
      renderDownloads();
    });
  });

  // Filters
  document.querySelectorAll('.filter-chip').forEach(chip => {
    chip.addEventListener('click', () => {
      document.querySelectorAll('.filter-chip').forEach(c => c.classList.remove('active'));
      chip.classList.add('active');
      currentFilter = chip.dataset.filter;
      renderDownloads();
    });
  });

  // Search
  document.getElementById('searchInput').addEventListener('input', e => {
    searchQuery = e.target.value.trim().toLowerCase();
    renderDownloads();
  });

  // Clear history
  document.getElementById('clearAllBtn').addEventListener('click', async () => {
    if (!confirm('Remove all completed downloads from history?')) return;
    const toErase = allDownloads.filter(d => d.state !== 'in_progress');
    for (const d of toErase) {
      await msg('ERASE_DOWNLOAD', { downloadId: d.id });
    }
    await loadDownloads();
  });

  // ── URL textarea: live validation hint ───────────────────────────────────
  document.getElementById('queueUrl').addEventListener('input', () => {
    const { valid, invalid } = parseUrlInput();
    const hint = document.getElementById('urlValidHint');
    const ta   = document.getElementById('queueUrl');
    if (valid.length === 0 && invalid.length === 0) {
      hint.textContent = ''; ta.className = ''; return;
    }
    if (invalid.length > 0 && valid.length === 0) {
      hint.textContent = `✕ ${invalid.length} invalid URL${invalid.length > 1 ? 's' : ''}`;
      hint.className = 'url-hint err'; ta.classList.add('has-error'); ta.classList.remove('has-valid');
    } else if (invalid.length > 0) {
      hint.textContent = `✓ ${valid.length} valid · ✕ ${invalid.length} invalid (will be skipped)`;
      hint.className = 'url-hint err'; ta.classList.add('has-error'); ta.classList.remove('has-valid');
    } else {
      hint.textContent = `✓ ${valid.length} URL${valid.length > 1 ? 's' : ''} ready`;
      hint.className = 'url-hint ok'; ta.classList.add('has-valid'); ta.classList.remove('has-error');
    }
    // Hide filename field when multiple URLs pasted
    document.getElementById('queueFilename').style.display = valid.length > 1 ? 'none' : '';
  });

  // Add to queue
  document.getElementById('addToQueueBtn').addEventListener('click', async () => {
    const { valid } = parseUrlInput();
    const filename  = document.getElementById('queueFilename').value.trim();
    const queueId   = document.getElementById('queueSelector').value || 'default';
    const priority  = parseInt(document.getElementById('prioritySelect')?.value || '0');
    if (valid.length === 0) return;

    for (const url of valid) {
      // Only apply custom filename for single-URL adds
      const fname = valid.length === 1 && filename ? filename : null;
      const res = await msg('ADD_TO_QUEUE', { url, filename: fname, queueId, priority });
      queue = res?.queue || queue;
    }

    document.getElementById('queueUrl').value      = '';
    document.getElementById('queueFilename').value = '';
    document.getElementById('urlValidHint').textContent = '';
    document.getElementById('urlValidHint').className   = 'url-hint';
    document.getElementById('queueUrl').className = '';
    document.getElementById('queueFilename').style.display = '';
    renderQueue();
    renderQueues();
  });

  // Enter key: Ctrl+Enter submits, plain Enter adds new line in textarea
  document.getElementById('queueUrl').addEventListener('keydown', e => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      document.getElementById('addToQueueBtn').click();
    }
  });

  // New named queue button
  document.getElementById('addQueueBtn').addEventListener('click', async () => {
    const name = prompt('New queue name:');
    if (!name || !name.trim()) return;
    const colorInput = prompt(
      `Color for "${name.trim()}"? (hex, e.g. #22c55e — leave blank for auto)`,
      ''
    );
    const color = colorInput?.trim().match(/^#[0-9a-fA-F]{3,6}$/) ? colorInput.trim() : undefined;
    await msg('ADD_NAMED_QUEUE', { name: name.trim(), color });
  });

  // Settings toggles
  ['autoStartToggle', 'notifyToggle', 'hideShelfToggle', 'interceptAllToggle', 'autoDeleteQueuesToggle'].forEach(id => {
    document.getElementById(id).addEventListener('click', function () {
      this.classList.toggle('on');
      saveSettings();
    });
  });
  document.getElementById('multiThreadToggle').addEventListener('click', function () {
    this.classList.toggle('on');
    const threadRow = document.getElementById('threadCountRow');
    if (threadRow) threadRow.style.display = this.classList.contains('on') ? '' : 'none';
    saveSettings();
  });
  document.getElementById('concurrentSelect').addEventListener('change', saveSettings);
  document.getElementById('maxPerDomainSelect')?.addEventListener('change', saveSettings);
  document.getElementById('threadCountSelect')?.addEventListener('change', saveSettings);

  // Workspace filter
  document.getElementById('workspaceFilter')?.addEventListener('change', e => {
    workspaceFilter = e.target.value;
    renderDownloads();
  });

  // Rule form
  document.getElementById('addRuleBtn')?.addEventListener('click', () => {
    const form = document.getElementById('ruleForm');
    form.style.display = form.style.display === 'none' ? '' : 'none';
  });
  document.getElementById('ruleFormCancel')?.addEventListener('click', () => {
    document.getElementById('ruleForm').style.display = 'none';
  });
  document.getElementById('ruleFormSave')?.addEventListener('click', async () => {
    const domain  = document.getElementById('ruleFormDomain').value.trim();
    const fileExt = document.getElementById('ruleFormExt').value.trim().replace(/^\./, '');
    const queueId = document.getElementById('ruleFormQueue').value || 'default';
    const priority = parseInt(document.getElementById('ruleFormPriority').value || '0');
    if (!domain && !fileExt) return;
    const res = await msg('ADD_RULE', {
      match:  { domain: domain || undefined, fileExt: fileExt || undefined },
      action: { queueId, priority },
    });
    rules = res?.rules || rules;
    renderRules();
    document.getElementById('ruleFormDomain').value  = '';
    document.getElementById('ruleFormExt').value     = '';
    document.getElementById('ruleForm').style.display = 'none';
  });

  // Fire all loads in parallel. loadDownloads() calls chrome.downloads.search
  // directly (no SW round-trip) so it resolves immediately. loadQueue()/loadQueues()
  // go through the SW; when they return they call renderDownloads/renderQueue
  // to overlay queued items on top of the already-visible downloads list.
  loadDownloads();
  loadSettings();
  loadRules();
  loadWorkspaceMap();
  loadQueue();
  loadQueues();
});

// ── Live updates from background ─────────────────────────────────────────────

chrome.runtime.onMessage.addListener((event) => {
  switch (event.type) {
    case 'DOWNLOAD_CREATED':
    case 'DOWNLOAD_CHANGED':
      // Handled directly via chrome.downloads.onCreated/onChanged listeners above.
      break;

    case 'QUEUE_UPDATED':
      queue = event.queue || [];
      renderDownloads(); // queued items appear in the downloads panel too
      renderQueue();
      renderQueues();
      break;

    case 'QUEUES_UPDATED':
      allQueues = event.queues || [];
      renderQueues();
      renderQueueToolbar();
      break;

    case 'DOWNLOAD_STARTED':
      // Item moved from pending queue to active
      if (event.item) {
        activeQueueItems = activeQueueItems.filter(a => a.downloadId !== event.downloadId);
        activeQueueItems.push({ downloadId: event.downloadId, item: event.item });
        renderQueue();
        renderQueues();
      }
      break;

    case 'DOWNLOAD_COMPLETE':
    case 'DOWNLOAD_FAILED':
      // Item left the active queue — reload both
      activeQueueItems = activeQueueItems.filter(a => a.downloadId !== event.downloadId);
      if (event.workspaceId && event.downloadId) {
        workspaceMap[event.downloadId] = event.workspaceId;
      }
      loadDownloads();
      loadQueue();
      break;

    case 'RULES_UPDATED':
      rules = event.rules || [];
      renderRules();
      break;

    case 'WORKSPACE_MAP_UPDATED':
      workspaceMap = event.workspaceMap || {};
      renderDownloads();
      break;
  }
});

// Direct chrome.downloads.onChanged listener on the page — no SW relay needed.
// Updates the local allDownloads array immediately without a full reload.
chrome.downloads.onChanged.addListener(delta => {
  const idx = allDownloads.findIndex(d => d.id === delta.id);
  if (idx !== -1) {
    const d = allDownloads[idx];
    if (delta.bytesReceived) d.bytesReceived = delta.bytesReceived.current;
    if (delta.totalBytes)    d.totalBytes    = delta.totalBytes.current;

    // Pure progress update while downloading — no structural change, no flash
    if (!delta.state && !delta.paused && !delta.filename && !delta.mime) {
      allDownloads[idx] = d;
      updateSpeeds();
      tickProgressBars();
      updateStats();
      return;
    }

    // Structural change (state, pause, filename) — full re-render needed
    if (delta.state)    d.state    = delta.state.current;
    if (delta.paused)   d.paused   = delta.paused.current;
    if (delta.filename) d.filename = delta.filename.current;
    if (delta.mime)     d.mime     = delta.mime.current;
    allDownloads[idx] = d;
    updateSpeeds();
    renderDownloads();
    updateStats();
  } else if (delta.state?.current === 'in_progress' || delta.filename) {
    // Download not in our list yet (or filename resolved before onCreated was
    // processed) — do a full refresh to pick it up with the correct name.
    loadDownloads();
  }
});

chrome.downloads.onCreated.addListener(downloadItem => {
  // Prepend to list immediately without waiting for a full reload.
  allDownloads.unshift(downloadItem);
  renderDownloads();
  updateStats();
});

// Periodic tick: refresh byte counts and update progress bars in-place (no flash)
setInterval(() => {
  const hasActive = allDownloads.some(d => d.state === 'in_progress' && !d.paused);
  if (!hasActive) return;
  searchDownloads().then(items => {
    allDownloads = items;
    updateSpeeds();
    tickProgressBars(); // surgical update — no full re-render
    updateStats();
  });
}, 1000);

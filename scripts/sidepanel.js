// DownloadFlow — Side Panel Script

let spDownloads     = [];
let spQueue         = [];
let spActiveItems   = [];  // { downloadId, item }
let spQueues        = [];
let spWorkspaceMap  = {};
let spSelectedQueue = 'all';

const spSpeedTracker = new Map();

// ─── Helpers ──────────────────────────────────────────────────────────────────

function esc(str) {
  const el = document.createElement('span');
  el.textContent = str;
  return el.innerHTML;
}

function msg(type, extra = {}) {
  return new Promise(res => {
    const timer = setTimeout(() => res(undefined), 5000);
    chrome.runtime.sendMessage({ type, ...extra }, response => {
      clearTimeout(timer);
      void chrome.runtime.lastError;
      res(response);
    });
  });
}

function formatBytes(bytes) {
  if (!bytes || bytes < 0) return '—';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  if (bytes < 1024 * 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + ' MB';
  return (bytes / 1024 / 1024 / 1024).toFixed(2) + ' GB';
}

function formatSpeed(bps) {
  if (!bps || bps <= 0) return '';
  return formatBytes(bps) + '/s';
}

function formatEta(bytes, speed) {
  if (!speed || speed <= 0 || !bytes || bytes <= 0) return '';
  const s = Math.ceil(bytes / speed);
  if (s < 60)   return s + 's';
  if (s < 3600) return Math.floor(s / 60) + 'm';
  return Math.floor(s / 3600) + 'h';
}

function getFilename(item) {
  if (item.filename && item.filename.trim()) {
    const raw = item.filename.replace(/\\/g, '/').split('/').pop();
    if (raw) { try { return decodeURIComponent(raw); } catch { return raw; } }
  }
  try {
    const raw = new URL(item.finalUrl || item.url).pathname.split('/').pop();
    if (raw) { try { return decodeURIComponent(raw); } catch { return raw; } }
  } catch {}
  return item.url || '—';
}

function getFileIcon(mime, filename) {
  const ext = (filename || '').split('.').pop().toLowerCase();
  if (['mp4','mkv','avi','mov','webm','m4v'].includes(ext) || (mime?.startsWith('video'))) return '📹';
  if (['mp3','flac','wav','ogg','aac','m4a'].includes(ext) || (mime?.startsWith('audio'))) return '🎵';
  if (['jpg','jpeg','png','gif','webp','svg','ico'].includes(ext) || (mime?.startsWith('image'))) return '🖼️';
  if (['zip','rar','7z','tar','gz','bz2'].includes(ext)) return '📦';
  if (['pdf','doc','docx','xls','xlsx','txt','md'].includes(ext)) return '📄';
  return '📎';
}

function getProgress(d) {
  if (!d.totalBytes || d.totalBytes <= 0) return -1;
  return Math.round((d.bytesReceived / d.totalBytes) * 100);
}

function searchDownloads() {
  return new Promise(res => chrome.downloads.search({ limit: 50, orderBy: ['-startTime'] }, res));
}

// ─── Speed tracking ───────────────────────────────────────────────────────────

function updateSpeeds() {
  const now = Date.now();
  for (const d of spDownloads) {
    if (d.state === 'in_progress' && !d.paused) {
      const prev = spSpeedTracker.get(d.id);
      if (prev) {
        const elapsed = (now - prev.time) / 1000;
        const delta   = d.bytesReceived - prev.bytes;
        const raw     = elapsed > 0 && delta >= 0 ? delta / elapsed : 0;
        const smoothed = raw > 0 ? raw * 0.3 + (prev.speed || 0) * 0.7 : (prev.speed || 0) * 0.85;
        spSpeedTracker.set(d.id, { bytes: d.bytesReceived, time: now, speed: smoothed });
      } else {
        spSpeedTracker.set(d.id, { bytes: d.bytesReceived, time: now, speed: 0 });
      }
    } else {
      spSpeedTracker.delete(d.id);
    }
  }
}

function tickProgressBars() {
  const list = document.getElementById('spDlList');
  for (const d of spDownloads) {
    if (d.state !== 'in_progress') continue;
    const card = list?.querySelector(`.sp-dl-card[data-id="${d.id}"]`);
    if (!card) continue;

    const nameEl = card.querySelector('.sp-dl-name');
    if (nameEl) {
      const realName = getFilename(d);
      if (nameEl.textContent !== realName) { nameEl.textContent = realName; nameEl.title = realName; }
    }

    const fill  = card.querySelector('.sp-prog-fill');
    const speed = card.querySelector('.sp-speed');
    if (!fill || !speed) continue;

    const pct  = getProgress(d);
    const spd  = spSpeedTracker.get(d.id);
    const spdStr = spd?.speed > 512 ? formatSpeed(spd.speed) : '';
    const remaining = d.totalBytes > 0 ? d.totalBytes - d.bytesReceived : 0;
    const etaStr = formatEta(remaining, spd?.speed);

    fill.style.width = (pct >= 0 ? pct : 0) + '%';
    speed.innerHTML = spdStr
      ? `<span class="sp-speed-val">↓ ${spdStr}${etaStr ? ' · ' + etaStr : ''}</span>`
      : (etaStr ? `⏱ ${etaStr}` : '');
  }
}

// ─── Render queue tabs ────────────────────────────────────────────────────────

function renderSpQueueTabs() {
  const el  = document.getElementById('spQueueTabs');
  const sel = document.getElementById('spQueueSel');

  const tabs = [{ id: 'all', name: 'All', color: null, paused: false }, ...spQueues];

  el.innerHTML = tabs.map(q => {
    const cnt = q.id === 'all'
      ? spQueue.length
      : spQueue.filter(i => (i.queueId || 'default') === q.id).length;
    const dot = q.color ? `<span class="q-dot" style="background:${q.color}"></span>` : '';
    return `<button class="sp-qtab${spSelectedQueue === q.id ? ' active' : ''}${q.paused ? ' paused' : ''}" data-qid="${q.id}">${dot}${esc(q.name)} <span class="qcnt">${cnt}</span></button>`;
  }).join('');

  el.querySelectorAll('.sp-qtab').forEach(btn => {
    btn.addEventListener('click', () => {
      spSelectedQueue = btn.dataset.qid;
      renderSpQueueTabs();
      renderSpQueue();
    });
  });

  if (sel) {
    const prev = sel.value;
    sel.innerHTML = spQueues.map(q =>
      `<option value="${q.id}">${q.paused ? '⏸ ' : ''}${esc(q.name)}</option>`
    ).join('');
    if (prev && spQueues.find(q => q.id === prev)) sel.value = prev;
  }
}

// ─── Render queue list ────────────────────────────────────────────────────────

function renderSpQueue() {
  const list  = document.getElementById('spQueueList');
  const empty = document.getElementById('spQueueEmpty');

  const visActive = spSelectedQueue === 'all'
    ? spActiveItems
    : spActiveItems.filter(a => (a.item.queueId || 'default') === spSelectedQueue);

  const visPending = spSelectedQueue === 'all'
    ? spQueue
    : spQueue.filter(i => (i.queueId || 'default') === spSelectedQueue);

  if (visActive.length === 0 && visPending.length === 0) {
    if (empty) { empty.style.display = 'block'; list.innerHTML = ''; list.appendChild(empty); }
    updateSpStats();
    return;
  }
  if (empty) empty.style.display = 'none';

  const activeHtml = visActive.map(({ downloadId, item }) => {
    let label = item.url;
    try { label = new URL(item.url).pathname.split('/').pop() || item.url; } catch {}
    const dl  = spDownloads.find(d => d.id === downloadId);
    const pct = dl && dl.totalBytes > 0 ? Math.round((dl.bytesReceived / dl.totalBytes) * 100) : -1;
    return `
      <div class="sp-qitem active-q" data-id="${downloadId}">
        <span class="sp-qnum">↓</span>
        <div class="sp-qinfo">
          <div class="sp-qurl" title="${esc(item.url)}">${esc(label)}</div>
          <div class="sp-qmeta">
            <span class="sp-active-badge">downloading</span>
            ${pct >= 0 ? `<span class="sp-pct">${pct}%</span>` : ''}
          </div>
          ${pct >= 0 ? `<div class="sp-qprog"><div class="sp-qprog-fill" style="width:${pct}%"></div></div>` : ''}
        </div>
      </div>`;
  }).join('');

  const pendingHtml = visPending.map((item, i) => {
    let label = item.url;
    try { label = new URL(item.url).pathname.split('/').pop() || item.url; } catch {}
    const q     = spQueues.find(q => q.id === (item.queueId || 'default'));
    const color = q?.color || '#636880';
    const priHtml = item.priority === 2
      ? `<span class="sp-priority-badge urgent">🔴 Urgent</span>`
      : item.priority === 1
        ? `<span class="sp-priority-badge high">🟡 High</span>`
        : '';
    return `
      <div class="sp-qitem">
        <span class="sp-qnum">${i + 1}</span>
        <span class="q-dot" style="background:${color}"></span>
        <div class="sp-qinfo">
          <div class="sp-qurl" title="${esc(item.url)}">${esc(label)}</div>
          <div class="sp-qmeta">${priHtml}</div>
        </div>
        <button class="sp-remove" data-item-id="${item.id}">✕</button>
      </div>`;
  }).join('');

  list.innerHTML = activeHtml + pendingHtml;

  list.querySelectorAll('.sp-remove').forEach(btn => {
    btn.addEventListener('click', async () => {
      const itemId = btn.dataset.itemId;
      const res = await msg('REMOVE_FROM_QUEUE', { itemId });
      spQueue = res?.queue || spQueue.filter(i => i.id !== itemId);
      renderSpQueue();
      renderSpQueueTabs();
    });
  });

  updateSpStats();
}

// ─── Render downloads ─────────────────────────────────────────────────────────

function renderSpDownloads() {
  const list = document.getElementById('spDlList');
  const recent = spDownloads.slice(0, 20);

  if (recent.length === 0) {
    list.innerHTML = '<div class="sp-dl-empty">No downloads yet</div>';
    return;
  }

  list.innerHTML = recent.map(d => {
    const name = getFilename(d);
    const icon = getFileIcon(d.mime, name);
    const status = d.paused ? 'paused' : (d.state || 'unknown');
    const pct  = getProgress(d);
    const size = formatBytes(d.totalBytes > 0 ? d.totalBytes : d.bytesReceived);
    const spd  = spSpeedTracker.get(d.id);
    const spdStr  = spd?.speed > 512 ? formatSpeed(spd.speed) : '';
    const remaining = d.totalBytes > 0 ? d.totalBytes - d.bytesReceived : 0;
    const etaStr = formatEta(remaining, spd?.speed);

    return `
      <div class="sp-dl-card ${status}" data-id="${d.id}">
        <span class="sp-file-icon">${icon}</span>
        <div class="sp-dl-info">
          <div class="sp-dl-name" title="${esc(name)}">${esc(name)}</div>
          <div class="sp-dl-meta">
            <span class="sp-status-tag sp-status-${status}">${status}</span>
            <span>${size !== '—' ? size : ''}</span>
          </div>
          ${d.state === 'in_progress' ? `
            <div class="sp-prog-bar"><div class="sp-prog-fill" style="width:${pct >= 0 ? pct : 0}%"></div></div>
            <div class="sp-speed">${spdStr
              ? `<span class="sp-speed-val">↓ ${spdStr}${etaStr ? ' · ' + etaStr : ''}</span>`
              : (etaStr ? `⏱ ${etaStr}` : '')}</div>
          ` : ''}
        </div>
      </div>`;
  }).join('');
}

// ─── Stats ────────────────────────────────────────────────────────────────────

function updateSpStats() {
  const active = spDownloads.filter(d => d.state === 'in_progress').length;
  document.getElementById('spStatTotal').textContent  = spDownloads.length;
  document.getElementById('spStatActive').textContent = active;
  document.getElementById('spStatQueued').textContent = spQueue.length + spActiveItems.length;
}

// ─── Load ─────────────────────────────────────────────────────────────────────

async function spLoadQueue() {
  const res  = await msg('GET_QUEUE');
  spQueue       = res?.queue  || [];
  spActiveItems = res?.active || [];
  renderSpQueueTabs();
  renderSpQueue();
}

async function spLoadQueues() {
  const res = await msg('GET_QUEUES');
  spQueues = res?.queues || [];
  renderSpQueueTabs();
}

async function spLoadDownloads() {
  spDownloads = await searchDownloads();
  updateSpeeds();
  renderSpDownloads();
  updateSpStats();
}

// ─── Event Wiring ─────────────────────────────────────────────────────────────

document.addEventListener('DOMContentLoaded', async () => {

  // Open full page
  document.getElementById('openPageBtn').addEventListener('click', () => {
    chrome.tabs.create({ url: chrome.runtime.getURL('pages/downloads.html') });
  });

  // Add to queue
  document.getElementById('spAddBtn').addEventListener('click', async () => {
    const raw     = document.getElementById('spUrl').value;
    const queueId = document.getElementById('spQueueSel').value || 'default';
    const priority = parseInt(document.getElementById('spPrioritySel').value || '0');
    const urls = raw.split(/[\n,]+/).map(s => s.trim()).filter(s => {
      try { const u = new URL(s); return u.protocol === 'http:' || u.protocol === 'https:'; } catch { return false; }
    });
    if (urls.length === 0) return;
    for (const url of urls) {
      const res = await msg('ADD_TO_QUEUE', { url, filename: null, queueId, priority });
      spQueue = res?.queue || spQueue;
    }
    document.getElementById('spUrl').value = '';
    renderSpQueue();
    renderSpQueueTabs();
  });

  // Ctrl+Enter to add
  document.getElementById('spUrl').addEventListener('keydown', e => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      document.getElementById('spAddBtn').click();
    }
  });

  // Load downloads immediately (direct API call, no SW dependency).
  // Queue/queues load concurrently from the SW and re-render when ready.
  spLoadDownloads();
  spLoadQueue();
  spLoadQueues();
});

// ─── Live SW messages ─────────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener(event => {
  switch (event.type) {
    case 'QUEUE_UPDATED':
      spQueue = event.queue || [];
      renderSpQueueTabs();
      renderSpQueue();
      break;

    case 'QUEUES_UPDATED':
      spQueues = event.queues || [];
      renderSpQueueTabs();
      break;

    case 'DOWNLOAD_STARTED':
      if (event.item) {
        spActiveItems = spActiveItems.filter(a => a.downloadId !== event.downloadId);
        spActiveItems.push({ downloadId: event.downloadId, item: event.item });
        renderSpQueue();
        renderSpQueueTabs();
      }
      break;

    case 'DOWNLOAD_COMPLETE':
    case 'DOWNLOAD_FAILED':
      spActiveItems = spActiveItems.filter(a => a.downloadId !== event.downloadId);
      spLoadDownloads();
      spLoadQueue();
      break;
  }
});

// ─── Direct chrome.downloads listeners ───────────────────────────────────────

chrome.downloads.onChanged.addListener(delta => {
  const idx = spDownloads.findIndex(d => d.id === delta.id);
  if (idx !== -1) {
    const d = spDownloads[idx];
    if (delta.bytesReceived) d.bytesReceived = delta.bytesReceived.current;
    if (delta.totalBytes)    d.totalBytes    = delta.totalBytes.current;

    // Pure progress — surgical update only
    if (!delta.state && !delta.paused && !delta.filename) {
      spDownloads[idx] = d;
      updateSpeeds();
      tickProgressBars();
      updateSpStats();
      return;
    }

    if (delta.state)    d.state    = delta.state.current;
    if (delta.paused)   d.paused   = delta.paused.current;
    if (delta.filename) d.filename = delta.filename.current;
    if (delta.mime)     d.mime     = delta.mime?.current;
    spDownloads[idx] = d;
    updateSpeeds();
    renderSpDownloads();
    updateSpStats();
  } else if (delta.state?.current === 'in_progress' || delta.filename) {
    spLoadDownloads();
  }
});

chrome.downloads.onCreated.addListener(item => {
  spDownloads.unshift(item);
  renderSpDownloads();
  updateSpStats();
});

// ─── Periodic tick ────────────────────────────────────────────────────────────
setInterval(() => {
  const hasActive = spDownloads.some(d => d.state === 'in_progress' && !d.paused);
  if (!hasActive) return;
  searchDownloads().then(items => {
    spDownloads = items;
    updateSpeeds();
    tickProgressBars();
    updateSpStats();
  });
}, 1000);

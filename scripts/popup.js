// DownloadFlow — Popup Script

// ─── Helpers ──────────────────────────────────────────────────────────────────

function esc(str) {
  const el = document.createElement('span');
  el.textContent = str;
  return el.innerHTML;
}

function msg(type, extra = {}) {
  return new Promise((res) => {
    const timer = setTimeout(() => res(undefined), 5000);
    chrome.runtime.sendMessage({ type, ...extra }, (response) => {
      clearTimeout(timer);
      void chrome.runtime.lastError;
      res(response);
    });
  });
}

function getFilename(item) {
  if (item.filename) return item.filename.split(/[/\\]/).pop() || item.filename;
  try { return new URL(item.url).pathname.split('/').pop() || item.url; } catch { return item.url; }
}

function formatBytes(b) {
  if (!b || b < 0) return '—';
  if (b < 1024) return b + ' B';
  if (b < 1048576) return (b / 1024).toFixed(1) + ' KB';
  return (b / 1048576).toFixed(1) + ' MB';
}

// ─── Event wiring ─────────────────────────────────────────────────────────────

document.getElementById('openPage').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('pages/downloads.html') });
});

document.getElementById('openPanel').addEventListener('click', async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.windowId) {
    chrome.sidePanel.open({ windowId: tab.windowId });
  }
  window.close();
});

document.getElementById('popAdd').addEventListener('click', async () => {
  const url = document.getElementById('popUrl').value.trim();
  if (!url) return;
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return;
  } catch { return; }
  await msg('ADD_TO_QUEUE', { url, filename: null });
  document.getElementById('popUrl').value = '';
  const toast = document.getElementById('toast');
  toast.classList.add('show');
  setTimeout(() => toast.classList.remove('show'), 2000);
});

document.getElementById('popUrl').addEventListener('keydown', e => {
  if (e.key === 'Enter') document.getElementById('popAdd').click();
});

// ─── Load recent downloads ────────────────────────────────────────────────────

async function loadRecent() {
  const downloads = await new Promise(res =>
    chrome.downloads.search({ limit: 6, orderBy: ['-startTime'] }, res)
  ).catch(() => []) || [];
  const list = document.getElementById('recentList');
  if (!downloads.length) {
    list.innerHTML = '<div style="color:var(--muted);font-size:11px">No downloads yet</div>';
    return;
  }
  list.innerHTML = downloads.map(d => `
    <div class="recent-item">
      <span class="dot ${d.paused ? 'paused' : d.state}"></span>
      <span class="r-name" title="${esc(getFilename(d))}">${esc(getFilename(d))}</span>
      <span class="r-size">${formatBytes(d.totalBytes > 0 ? d.totalBytes : d.bytesReceived)}</span>
    </div>`).join('');
}

loadRecent();

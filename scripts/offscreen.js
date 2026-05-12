// DownloadFlow — Offscreen Document
// Handles multi-threaded chunked downloading where blob URL creation is required.
// Runs as an offscreen document so that URL.createObjectURL() is available.

// ─── Config ──────────────────────────────────────────────────────────────────
const MIN_BYTES = 5   * 1024 * 1024;   //   5 MB — below this, single-thread is fast enough
const MAX_BYTES = 500 * 1024 * 1024;   // 500 MB — above this, avoid huge in-RAM blobs

// ─── Message listener ────────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type !== 'MULTI_THREAD_DOWNLOAD') return false;
  runChunkedDownload(msg)
    .then(sendResponse)
    .catch(err => sendResponse({ fallback: true, reason: err.message }));
  return true; // keep channel open for async response
});

// ─── Core chunked download ────────────────────────────────────────────────────
async function runChunkedDownload({ url, filename, threadCount = 4 }) {
  // ── Step 1: HEAD probe ──────────────────────────────────────────────────
  let head;
  try {
    head = await fetch(url, { method: 'HEAD' });
  } catch {
    return { fallback: true, reason: 'head_request_failed' };
  }

  if (!head.ok) return { fallback: true, reason: `head_status_${head.status}` };

  const acceptRanges  = (head.headers.get('Accept-Ranges') || '').toLowerCase();
  const contentLength = parseInt(head.headers.get('Content-Length') || '0', 10);
  const contentType   = head.headers.get('Content-Type') || 'application/octet-stream';

  // Server must declare byte-range support and provide a usable content-length
  if (
    acceptRanges !== 'bytes' ||
    !contentLength ||
    contentLength < MIN_BYTES ||
    contentLength > MAX_BYTES
  ) {
    return { fallback: true, reason: 'not_suitable' };
  }

  // ── Step 2: Parallel range fetches ─────────────────────────────────────
  const n         = Math.min(Math.max(2, threadCount), 8);
  const chunkSize = Math.ceil(contentLength / n);

  const fetches = Array.from({ length: n }, (_, i) => {
    const start = i * chunkSize;
    const end   = Math.min(start + chunkSize - 1, contentLength - 1);
    return fetch(url, { headers: { Range: `bytes=${start}-${end}` } })
      .then(r => {
        // 206 = Partial Content (expected); some servers echo 200 for small ranges
        if (r.status !== 206 && r.status !== 200) {
          throw new Error(`chunk_${i}_http_${r.status}`);
        }
        return r.arrayBuffer();
      });
  });

  let buffers;
  try {
    buffers = await Promise.all(fetches);
  } catch (e) {
    return { fallback: true, reason: e.message };
  }

  // ── Step 3: Combine → Blob → download ──────────────────────────────────
  const blob      = new Blob(buffers, { type: contentType });
  const objectUrl = URL.createObjectURL(blob);

  let downloadId;
  try {
    downloadId = await new Promise((resolve, reject) => {
      const opts = { url: objectUrl, saveAs: false };
      if (filename) opts.filename = filename;
      chrome.downloads.download(opts, id => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
        } else {
          resolve(id);
        }
      });
    });
  } finally {
    // Chrome reads blob data into its own buffer when the download begins;
    // revoking here is safe and frees memory immediately.
    URL.revokeObjectURL(objectUrl);
  }

  return { downloadId };
}

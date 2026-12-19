"use strict";

// Catches plain left-clicks on magnet and .torrent links and hands them to the
// service worker. Can be switched off in the options.

let enabled = true;

chrome.storage.local.get({ interceptClicks: true }).then((s) => {
  enabled = s.interceptClicks;
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.interceptClicks) {
    enabled = changes.interceptClicks.newValue;
  }
});

function isTorrentLink(href) {
  if (/^magnet:/i.test(href)) return true;
  try {
    const url = new URL(href);
    return /^https?:$/.test(url.protocol) && /\.torrent$/i.test(url.pathname);
  } catch {
    return false;
  }
}

document.addEventListener(
  "click",
  (e) => {
    // isTrusted: ignore clicks faked by the page's own scripts.
    if (!enabled || !e.isTrusted || e.button !== 0) return;
    if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;

    // composedPath: the real target, also for links inside a shadow DOM.
    const target = (e.composedPath && e.composedPath()[0]) || e.target;
    const link = target instanceof Element ? target.closest("a[href], area[href]") : null;
    if (!link || !isTorrentLink(link.href)) return;

    // After an update or reload of the extension this script is cut off from
    // it; let the click through instead of swallowing it.
    if (!chrome.runtime?.id) return;

    const href = link.href;
    e.preventDefault();
    e.stopPropagation();
    try {
      chrome.runtime.sendMessage({ type: "add", url: href }).then(
        (result) => {
          // An ordinary page whose address ends in .torrent: open it after all.
          if (result && result.notTorrent) location.assign(href);
        },
        () => {}
      );
    } catch {
      location.assign(href); // the extension is gone; behave like a normal link
    }
  },
  true
);

// The service worker asks us to download torrent files, because a request made
// from the page carries the site's cookies and Referer and so passes logins and
// anti-bot checks. Chrome messages are JSON, so the file goes back as base64.
function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

const FETCH_TIMEOUT = 25000; // ms
const MAX_TORRENT_BYTES = 32 * 1024 * 1024;

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((resolve, reject) => setTimeout(() => reject(new Error("timed out")), ms)),
  ]);
}

async function download(url) {
  const res = await fetch(url, { credentials: "include" });
  if (!res.ok) return { ok: false, status: res.status };
  if (Number(res.headers.get("content-length")) > MAX_TORRENT_BYTES) {
    return { ok: false, error: "too large" };
  }
  return {
    ok: true,
    data: toBase64(await res.arrayBuffer()),
    disposition: res.headers.get("content-disposition"),
  };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type !== "fetch" || typeof msg.url !== "string") return;
  withTimeout(download(msg.url), FETCH_TIMEOUT)
    .catch((e) => ({ ok: false, error: String(e) }))
    .then(sendResponse);
  return true; // the answer is sent asynchronously
});

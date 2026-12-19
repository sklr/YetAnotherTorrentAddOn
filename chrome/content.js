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

    const link = e.target instanceof Element ? e.target.closest("a[href]") : null;
    if (!link || !isTorrentLink(link.href)) return;

    e.preventDefault();
    e.stopPropagation();
    chrome.runtime.sendMessage({ type: "add", url: link.href }).catch(() => {});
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

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type !== "fetch" || typeof msg.url !== "string") return;
  (async () => {
    try {
      const res = await fetch(msg.url, { credentials: "include" });
      if (!res.ok) return { ok: false, status: res.status };
      return {
        ok: true,
        data: toBase64(await res.arrayBuffer()),
        disposition: res.headers.get("content-disposition"),
      };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  })().then(sendResponse);
  return true; // the answer is sent asynchronously
});

"use strict";

// Catches plain left-clicks on magnet and .torrent links and hands them to the
// background page. Can be switched off in the options.

let enabled = true;

browser.storage.local.get({ interceptClicks: true }).then((s) => {
  enabled = s.interceptClicks;
});

browser.storage.onChanged.addListener((changes, area) => {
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
    browser.runtime.sendMessage({ type: "add", url: link.href });
  },
  true
);

// The background page asks us to download torrent files, because a request
// made from the page carries the site's cookies and Referer and so passes
// logins and anti-bot checks.
async function pageFetch(url) {
  const init = { credentials: "include" };
  // content.fetch behaves exactly like the page's own fetch; fall back to the
  // content-script fetch, which can also reach other origins.
  if (typeof content !== "undefined" && typeof content.fetch === "function") {
    try {
      const res = await content.fetch(url, init);
      if (res.ok) return res;
    } catch {
      // try the other one
    }
  }
  return fetch(url, init);
}

browser.runtime.onMessage.addListener((msg) => {
  if (msg?.type !== "fetch" || typeof msg.url !== "string") return;
  return (async () => {
    try {
      const res = await pageFetch(msg.url);
      if (!res.ok) return { ok: false, status: res.status };
      const bytes = new Uint8Array(await res.arrayBuffer());
      return {
        ok: true,
        data: Uint8Array.from(bytes).buffer, // copy into this script's own realm
        disposition: res.headers.get("content-disposition"),
      };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  })();
});

"use strict";

const MENU_ID = "send-torrent";
const SELF_URL = browser.runtime.getURL("");

// ---------------------------------------------------------------------------
// CSRF workaround
//
// qBittorrent rejects API requests whose Origin/Referer don't match its own
// host, and requests from an extension carry a moz-extension:// origin. So we
// rewrite those two headers, but only on requests this extension itself makes
// to the configured server.
// ---------------------------------------------------------------------------

// Only requests carrying this mark are rewritten, and any other request from
// the extension to the client's address is cancelled. Without that, a site
// could redirect the download of a "torrent" to the client's API and have it
// arrive there looking like the client's own web interface.
const API_MARK = "x-yatao-request";
const API_SECRET = randomHex(16);

function prepareApiRequest(url, init) {
  return [url, { ...init, headers: { ...(init.headers || {}), [API_MARK]: API_SECRET } }];
}

let headerListener = null;
let serverOrigin = ""; // origin of the configured client, "" if none

function installHeaderRewrite(serverUrl) {
  serverOrigin = "";
  if (headerListener) {
    browser.webRequest.onBeforeSendHeaders.removeListener(headerListener);
    headerListener = null;
  }

  let server;
  try {
    server = new URL(serverUrl);
  } catch {
    return; // not configured yet
  }
  if (!/^https?:$/.test(server.protocol)) return;
  serverOrigin = server.origin;

  headerListener = (details) => {
    if (!(details.originUrl || "").startsWith(SELF_URL)) return {};
    // Match patterns can't contain a port, so check the full origin here.
    if (new URL(details.url).origin !== server.origin) return {};

    const marked = details.requestHeaders.some(
      (h) => h.name.toLowerCase() === API_MARK && h.value === API_SECRET
    );
    if (!marked) return { cancel: true };

    const headers = details.requestHeaders.filter(
      (h) => !/^(origin|referer)$/i.test(h.name) && h.name.toLowerCase() !== API_MARK
    );
    headers.push(
      { name: "Origin", value: server.origin },
      { name: "Referer", value: server.origin + "/" }
    );
    return { requestHeaders: headers };
  };

  browser.webRequest.onBeforeSendHeaders.addListener(
    headerListener,
    // Only fetches: a tab opened from the toolbar button also has this extension
    // as its origin, and would be cancelled for not carrying the mark.
    { urls: [`${server.protocol}//${server.hostname}/*`], types: ["xmlhttprequest"] },
    ["blocking", "requestHeaders"]
  );
}

// ---------------------------------------------------------------------------
// qBittorrent Web API
// ---------------------------------------------------------------------------

async function qbFetch(settings, path, init = {}) {
  if (!settings.serverUrl) {
    throw new Error("No qBittorrent server configured. Open the extension's options.");
  }
  try {
    return await apiFetch(settings.serverUrl + path, {
      credentials: "include", // the session cookie lives in Firefox's cookie jar
      cache: "no-store",
      ...init,
    });
  } catch (e) {
    throw new Error(`Can't reach qBittorrent at ${settings.serverUrl} (${e.message})`);
  }
}

async function login(settings) {
  const res = await qbFetch(settings, "/api/v2/auth/login", {
    method: "POST",
    body: new URLSearchParams({
      username: settings.username,
      password: settings.password,
    }),
  });
  if (res.status === 403) {
    throw new Error("qBittorrent has banned this IP after too many failed logins.");
  }
  const text = (await res.text()).trim();
  if (!res.ok) throw new Error(`Login failed (HTTP ${res.status}).`);
  if (text === "Fails.") throw new Error("Login failed. Check the username and password.");
}

// Run a request, logging in and retrying once if the session is missing/expired.
async function authedFetch(settings, path, init) {
  let res = await qbFetch(settings, path, init);
  if (res.status === 401 || res.status === 403) {
    await login(settings);
    res = await qbFetch(settings, path, init);
  }
  return res;
}

// Pull the filename out of a Content-Disposition header, or "" if there is none.
function dispositionFilename(header) {
  if (!header) return "";
  const extended = /filename\*\s*=\s*[\w-]*'[^']*'([^;]+)/i.exec(header);
  if (extended) {
    try {
      return decodeURIComponent(extended[1].trim());
    } catch {
      // fall through to the plain form
    }
  }
  const plain = /filename\s*=\s*("([^"]*)"|[^;]+)/i.exec(header);
  if (!plain) return "";
  return (plain[2] !== undefined ? plain[2] : plain[1]).trim();
}

// A .torrent is a bencoded dictionary, so it always starts with "d".
function looksLikeTorrent(data) {
  return data.byteLength > 0 && new Uint8Array(data, 0, 1)[0] === 0x64;
}

// Ask the page the link was clicked on to download the file. The request then
// looks exactly like the site's own (cookies, Referer, same-origin), which
// gets past logins and anti-bot checks that reject a background request.
async function fetchViaPage(url, source) {
  try {
    const r = await browser.tabs.sendMessage(
      source.tabId,
      { type: "fetch", url },
      { frameId: source.frameId }
    );
    return r && r.ok ? r : null;
  } catch {
    return null; // no content script in that tab (blank tab, restricted page)
  }
}

async function fetchDirect(url) {
  try {
    const res = await timedFetch(url, { credentials: "include" }, DOWNLOAD_TIMEOUT);
    if (!res.ok) return null;
    if (Number(res.headers.get("content-length")) > MAX_TORRENT_BYTES) return null;
    return {
      data: await res.arrayBuffer(),
      disposition: res.headers.get("content-disposition"),
    };
  } catch {
    return null;
  }
}

// Download a .torrent in the browser and return it as a File.
// Returns null if every attempt to download failed, so the caller can fall
// back to letting the torrent client fetch the URL itself.
async function fetchTorrentFile(url, source) {
  let got = null;
  let sawOther = false;

  const attempts = [];
  if (source) attempts.push(() => fetchViaPage(url, source));
  attempts.push(() => fetchDirect(url));

  for (const attempt of attempts) {
    const r = await attempt();
    if (!r) continue;
    if (looksLikeTorrent(r.data)) {
      got = r;
      break;
    }
    sawOther = true;
  }

  if (!got) {
    if (sawOther) {
      const error = new Error("That link didn't return a torrent file (maybe a login or download page).");
      error.notTorrent = true; // an ordinary page; a clicked link can simply be opened
      throw error;
    }
    return null;
  }

  let name = dispositionFilename(got.disposition);
  if (!name) {
    try {
      name = decodeURIComponent(new URL(url).pathname.split("/").pop() || "");
    } catch {
      // fall through to the default name
    }
  }
  if (!name) name = "download";
  if (!/\.torrent$/i.test(name)) name += ".torrent";
  return new File([got.data], name, { type: "application/x-bittorrent" });
}

// qBittorrent has no priority field when adding. Its priority is the queue
// position, which can only be changed by torrent hash. To find the hash of the
// torrent just added, it is added with a throwaway tag, looked up by that tag,
// moved, and the tag is removed again.
// Returns a warning text if the priority could not be applied, else "".
async function qbApplyPriority(settings, priority, marker) {
  const post = (path, fields) =>
    authedFetch(settings, path, { method: "POST", body: new URLSearchParams(fields) });
  try {
    let hashes = "";
    for (let attempt = 0; attempt < 5 && !hashes; attempt++) {
      if (attempt) await new Promise((resolve) => setTimeout(resolve, 400));
      const res = await authedFetch(
        settings,
        `/api/v2/torrents/info?tag=${encodeURIComponent(marker)}`
      );
      if (res.ok) hashes = (await res.json()).map((t) => t.hash).join("|");
    }
    if (!hashes) return "The priority could not be set: the torrent did not show up in time.";

    const res = await post(
      priority === "high" ? "/api/v2/torrents/topPrio" : "/api/v2/torrents/bottomPrio",
      { hashes }
    );
    if (res.status === 409) {
      return "The priority was not set: torrent queueing is switched off in qBittorrent.";
    }
    if (!res.ok) return `The priority could not be set (HTTP ${res.status}).`;
    return "";
  } catch (e) {
    return `The priority could not be set (${e.message}).`;
  } finally {
    // Deleting the tag also takes it off the torrent.
    await post("/api/v2/torrents/deleteTags", { tags: marker }).catch(() => {});
  }
}

// payload: { file } (a .torrent File) or { url } (a magnet or http link).
// options: { savePath, priority } where priority is "low", "normal" or "high".
// Returns a warning text for the user, or "".
async function qbAdd(settings, payload, { savePath, priority }) {
  const form = new FormData();

  // The hash lookup needs the torrent to exist right away, which is not the
  // case when qBittorrent still has to download the .torrent from a URL.
  const immediate = Boolean(payload.file) || /^magnet:/i.test(payload.url);
  const wantsPriority = priority !== "normal";
  const marker = wantsPriority && immediate ? `yatao-${randomHex(4)}` : "";
  const tags = [settings.tags, marker].filter(Boolean).join(",");
  if (payload.file) form.append("torrents", payload.file, payload.file.name);
  else form.append("urls", payload.url);

  if (settings.category) form.append("category", settings.category);
  if (savePath) form.append("savepath", savePath);
  if (tags) form.append("tags", tags);
  if (settings.startPaused) {
    form.append("paused", "true"); // qBittorrent 4.x
    form.append("stopped", "true"); // qBittorrent 5.x
  }

  const res = await authedFetch(settings, "/api/v2/torrents/add", {
    method: "POST",
    body: form,
  });
  const text = (await res.text()).trim();

  if (res.status === 415) throw new Error("qBittorrent says the torrent file is not valid.");
  if (res.status === 401 || res.status === 403) {
    throw new Error("qBittorrent refused the request (not authorised).");
  }
  if (!res.ok) throw new Error(`qBittorrent returned HTTP ${res.status}. ${text}`.trim());
  if (text === "Fails.") {
    throw new Error("qBittorrent rejected the torrent. It may already be in the list.");
  }

  if (marker) return qbApplyPriority(settings, priority, marker);
  if (wantsPriority) {
    return "The priority was not set: qBittorrent is still fetching this torrent from its link.";
  }
  return "";
}

async function qbTest(settings) {
  await login(settings); // always log in, so wrong credentials are reported
  const res = await qbFetch(settings, "/api/v2/app/version");
  if (!res.ok) throw new Error(`Logged in, but the version check returned HTTP ${res.status}.`);
  return `Connected to qBittorrent ${(await res.text()).trim()}`;
}

async function qbDefaultSavePath(settings) {
  const res = await authedFetch(settings, "/api/v2/app/defaultSavePath");
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.text()).trim();
}

// ---------------------------------------------------------------------------
// Transmission RPC
// ---------------------------------------------------------------------------

let trSessionId = "";

function bufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

// Accepts the bare server address, the web UI address or the full RPC address.
function trEndpoint(settings) {
  const base = settings.serverUrl.replace(/\/web$/i, "");
  if (/\/rpc$/i.test(base)) return base;
  if (/\/transmission$/i.test(base)) return base + "/rpc";
  return base + "/transmission/rpc";
}

async function trRpc(settings, method, args = {}) {
  if (!settings.serverUrl) {
    throw new Error("No Transmission server configured. Open the extension's options.");
  }
  const headers = { "Content-Type": "application/json" };
  if (settings.username || settings.password) {
    const login = new TextEncoder().encode(`${settings.username}:${settings.password}`);
    headers.Authorization = "Basic " + bufferToBase64(login);
  }

  // Transmission answers 409 with a session id that must be sent back; that
  // happens on the first request and whenever the id expires.
  for (let attempt = 0; attempt < 2; attempt++) {
    if (trSessionId) headers["X-Transmission-Session-Id"] = trSessionId;

    let res;
    try {
      res = await apiFetch(
        trEndpoint(settings),
        {
          method: "POST",
          headers,
          body: JSON.stringify({ method, arguments: args }),
          credentials: "omit", // auth goes in the header; avoids a browser login prompt
          cache: "no-store",
        },
        settings.timeoutMs
      );
    } catch (e) {
      throw new Error(`Can't reach Transmission at ${settings.serverUrl} (${e.message})`);
    }

    if (res.status === 409) {
      trSessionId = res.headers.get("X-Transmission-Session-Id") || "";
      continue;
    }
    if (res.status === 401) throw new Error("Transmission rejected the username or password.");
    if (res.status === 403) {
      throw new Error("Transmission refused the connection. Check its RPC whitelist settings.");
    }
    if (!res.ok) throw new Error(`Transmission returned HTTP ${res.status}.`);

    let body;
    try {
      body = await res.json();
    } catch {
      throw new Error("That address didn't answer like a Transmission RPC server.");
    }
    if (body.result !== "success") throw new Error(`Transmission: ${body.result}`);
    return body.arguments || {};
  }
  throw new Error("Transmission kept rejecting the session id.");
}

const TR_PRIORITY = { low: -1, normal: 0, high: 1 };

async function trAdd(settings, payload, { savePath, priority }) {
  const args = { paused: settings.startPaused };
  if (priority !== "normal") args.bandwidthPriority = TR_PRIORITY[priority];
  if (payload.file) args.metainfo = bufferToBase64(await payload.file.arrayBuffer());
  else args.filename = payload.url;

  if (savePath) args["download-dir"] = savePath;
  const labels = settings.tags.split(",").map((t) => t.trim()).filter(Boolean);
  if (labels.length) args.labels = labels; // Transmission 4.0+; older versions ignore it

  const result = await trRpc(settings, "torrent-add", args);
  if (result["torrent-duplicate"]) {
    throw new Error("Transmission already has this torrent in its list.");
  }
  return "";
}

async function trTest(settings) {
  const session = await trRpc(settings, "session-get");
  return `Connected to Transmission ${session.version || ""}`.trim();
}

async function trDefaultSavePath(settings) {
  const session = await trRpc(settings, "session-get");
  return session["download-dir"] || "";
}

// ---------------------------------------------------------------------------
// Client-independent operations
// ---------------------------------------------------------------------------

const CLIENTS = {
  qbittorrent: { add: qbAdd, test: qbTest, defaultSavePath: qbDefaultSavePath },
  transmission: { add: trAdd, test: trTest, defaultSavePath: trDefaultSavePath },
  ...EXTRA_CLIENTS, // clients.js
};

async function activeClient() {
  const settings = await getSettings();
  const clientName = CLIENT_NAMES[settings.client];
  if (settings.credentialsError) {
    throw new Error(
      `The saved ${clientName} login could not be decrypted. Enter it again in the extension's options.`
    );
  }
  return { settings, clientName, client: CLIENTS[settings.client] };
}

async function addTorrent(link, source) {
  const { settings, clientName, client } = await activeClient();
  checkLink(link, settings, clientName);
  let name = describe(link);
  let payload = { url: link };

  if (!/^magnet:/i.test(link)) {
    const file = await fetchTorrentFile(link, source);
    if (file) {
      payload = { file };
      name = file.name;
    }
  }

  const options = { savePath: settings.savePath, priority: "normal" };
  if (settings.askSavePath) {
    const choice = await askSavePath(name, settings, clientName);
    if (choice === null) return { cancelled: true };
    Object.assign(options, choice);
    await rememberPath(options.savePath);
  }

  const warning = await client.add(settings, payload, options);
  const passedUrl = !payload.file && !/^magnet:/i.test(link);
  return { name, passedUrl, clientName, warning };
}

// Work out which client answers at the configured address.
async function detectClient(settings) {
  if (!settings.serverUrl) {
    throw new Error("Enter the address of your torrent client.");
  }
  settings = { ...settings, timeoutMs: PROBE_TIMEOUT }; // don't wait long on each guess
  let reached = false;
  let unreachable = 0;

  // Transmission: its RPC endpoint answers 409 with a session id, or 401 with
  // a "Transmission" realm when it wants a login.
  try {
    const res = await apiFetch(
      trEndpoint(settings),
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ method: "session-get" }),
        credentials: "omit",
        cache: "no-store",
      },
      PROBE_TIMEOUT
    );
    reached = true;
    if (res.headers.get("X-Transmission-Session-Id")) return "transmission";
    if (/transmission/i.test(res.headers.get("WWW-Authenticate") || "")) return "transmission";
    if (/transmission/i.test(res.headers.get("Server") || "")) return "transmission";
  } catch {
    unreachable++; // not reachable on this path; try the others
  }

  // qBittorrent: the version endpoint answers with a version number. When it
  // wants a login it only says 401/403, which is too vague to trust before the
  // other clients have been ruled out.
  let maybeQbittorrent = false;
  try {
    const res = await apiFetch(
      settings.serverUrl + "/api/v2/app/webapiVersion",
      { credentials: "include", cache: "no-store" },
      PROBE_TIMEOUT
    );
    reached = true;
    if (res.ok && /^\d+(\.\d+)+$/.test((await res.text()).trim())) return "qbittorrent";
    maybeQbittorrent =
      (res.status === 401 || res.status === 403) && !res.headers.get("WWW-Authenticate");
  } catch {
    unreachable++;
  }

  // Two addresses on the server gave no answer at all: it is down or the
  // address is wrong, and trying six more clients would only take longer.
  if (unreachable === 2) throw new Error(`Can't reach a server at ${settings.serverUrl}.`);

  for (const [id, client] of Object.entries(EXTRA_CLIENTS)) {
    try {
      if (await client.probe(settings)) return id;
      reached = true;
    } catch {
      // not reachable on this client's path
    }
  }

  if (maybeQbittorrent) return "qbittorrent";
  if (!reached) throw new Error(`Can't reach a server at ${settings.serverUrl}.`);
  throw new Error(`The server at ${settings.serverUrl} doesn't look like a supported torrent client.`);
}

async function testConnection() {
  const detected = await detectClient(await getSettings());
  await browser.storage.local.set({ client: detected });
  const { settings, client } = await activeClient();
  return client.test(settings);
}

async function defaultSavePath() {
  const { settings, client } = await activeClient();
  return client.defaultSavePath(settings);
}

// ---------------------------------------------------------------------------
// "Where to save?" dialog
// ---------------------------------------------------------------------------

const pendingDialogs = new Map(); // id -> { info, resolve, windowId }
let dialogSeq = 0;

// Opens a small window asking for the save folder and priority. Resolves to
// { savePath, priority } (savePath "" = the client's default) or null if the
// user cancelled.
async function askSavePath(name, settings, clientName) {
  let defaultPath = "";
  try {
    defaultPath = await defaultSavePath();
  } catch {
    // no hint; a real connection problem is reported when the torrent is added
  }
  const stored = await browser.storage.local.get("recentPaths");
  const recentPaths = (stored.recentPaths || []).slice(0, settings.recentPathsCount);

  const id = String(++dialogSeq);
  const entry = {
    info: { name, clientName, initial: settings.savePath, defaultPath, recentPaths },
    resolve: null,
    windowId: null,
  };
  const result = new Promise((resolve) => {
    entry.resolve = resolve;
  });
  pendingDialogs.set(id, entry); // before the window exists, so it can't miss it

  try {
    const win = await browser.windows.create({
      url: browser.runtime.getURL(`dialog.html?id=${id}`),
      type: "popup",
      width: 580,
      // room for the list of recent folders
      height: 370 + (recentPaths.length ? 44 + Math.min(recentPaths.length, 6) * 36 : 0),
    });
    entry.windowId = win.id;
  } catch (e) {
    pendingDialogs.delete(id);
    throw new Error(`Couldn't open the save folder dialog (${e.message})`);
  }
  return result;
}

function finishDialog(id, choice) {
  const entry = pendingDialogs.get(id);
  if (!entry) return;
  pendingDialogs.delete(id);
  entry.resolve(choice);
  if (entry.windowId !== null) browser.windows.remove(entry.windowId).catch(() => {});
}

// Closing the dialog window counts as cancelling.
browser.windows.onRemoved.addListener((windowId) => {
  for (const [id, entry] of pendingDialogs) {
    if (entry.windowId === windowId) {
      pendingDialogs.delete(id);
      entry.resolve(null);
    }
  }
});

async function rememberPath(path) {
  if (!path) return;
  const { recentPaths = [] } = await browser.storage.local.get("recentPaths");
  const next = [path, ...recentPaths.filter((p) => p !== path)].slice(0, RECENT_PATHS_MAX);
  await browser.storage.local.set({ recentPaths: next });
}

// ---------------------------------------------------------------------------
// UI glue
// ---------------------------------------------------------------------------

function notify(title, message) {
  browser.notifications.create({
    type: "basic",
    iconUrl: browser.runtime.getURL("plane.svg"),
    title,
    message,
  });
}

function describe(link) {
  if (/^magnet:/i.test(link)) {
    const dn = /[?&]dn=([^&]+)/.exec(link);
    if (dn) {
      try {
        return decodeURIComponent(dn[1].replace(/\+/g, " "));
      } catch {
        return dn[1];
      }
    }
    return "Magnet link";
  }
  try {
    return decodeURIComponent(new URL(link).pathname.split("/").pop()) || link;
  } catch {
    return link;
  }
}

// source: { tabId, frameId } of the page the link came from, if known.
// fromClick: the link was clicked on a page, which can still open it normally
// if it turns out to be an ordinary page.
async function send(link, source, fromClick = false) {
  try {
    const { name, passedUrl, cancelled, clientName, warning } = await addTorrent(link, source);
    if (cancelled) return { ok: false, message: "Cancelled" };
    if (passedUrl) {
      notify(
        `Link passed to ${clientName}`,
        `The browser couldn't download ${name}, so ${clientName} will try the link itself. ` +
          "This fails if the site needs a login."
      );
    } else {
      notify(`Sent to ${clientName}`, warning ? `${name}\n\n${warning}` : name);
    }
    return { ok: true };
  } catch (e) {
    if (e.notTorrent && fromClick) return { ok: false, notTorrent: true };
    notify("Failed to add torrent", e.message);
    return { ok: false, message: e.message };
  }
}

browser.menus.create({
  id: MENU_ID,
  title: "Send to torrent client", // replaced with the client's name once settings load
  contexts: ["link"],
});

function updateMenu(settings) {
  const clientName = CLIENT_NAMES[settings.client];
  browser.menus.update(MENU_ID, {
    title: `Send to ${clientName}`,
    visible: settings.showContextMenu,
  });
  browser.browserAction.setTitle({ title: `Open ${clientName}` });
}

// The address of the client's own web interface.
function clientUiUrl(settings) {
  const extra = EXTRA_CLIENTS[settings.client];
  if (extra) return extra.uiUrl(settings);
  if (settings.client === "transmission") {
    return trEndpoint(settings).replace(/\/rpc$/i, "/web/");
  }
  return settings.serverUrl + "/";
}

// Toolbar button: open the client's web UI, or the options if nothing is set
// up yet or the address is not one a tab can open.
browser.browserAction.onClicked.addListener(async () => {
  const settings = await getSettings();
  const url = settings.configured ? clientUiUrl(settings) : "";
  if (!/^https?:\/\//i.test(url)) {
    browser.runtime.openOptionsPage();
    return;
  }
  browser.tabs.create({ url }).catch(() => browser.runtime.openOptionsPage());
});

browser.menus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== MENU_ID || !info.linkUrl) return;
  send(info.linkUrl, tab ? { tabId: tab.id, frameId: info.frameId || 0 } : null);
});

browser.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.type === "add" && typeof msg.url === "string") {
    return send(
      msg.url,
      sender.tab ? { tabId: sender.tab.id, frameId: sender.frameId || 0 } : null,
      true
    );
  }
  // Everything else is for the extension's own pages, not for content scripts.
  if (sender.id !== browser.runtime.id || !(sender.url || "").startsWith(SELF_URL)) return;

  if (msg?.type === "dialogInit") {
    return Promise.resolve(pendingDialogs.get(msg.id)?.info || null);
  }
  if (msg?.type === "dialogResult") {
    finishDialog(
      msg.id,
      typeof msg.savePath === "string"
        ? {
            savePath: msg.savePath.trim(),
            priority: msg.priority in TR_PRIORITY ? msg.priority : "normal",
          }
        : null
    );
    return;
  }
  if (msg?.type === "defaultSavePath") {
    return defaultSavePath().then(
      (path) => ({ ok: true, path }),
      (e) => ({ ok: false, message: e.message })
    );
  }
  if (msg?.type === "test") {
    return testConnection().then(
      (message) => ({ ok: true, message }),
      (e) => ({ ok: false, message: e.message })
    );
  }
});

// ---------------------------------------------------------------------------
// Torrent downloads served by scripts (dl.php?id=123 and the like)
//
// Such links can't be recognised from the URL, so we look at the response
// instead: if a page navigation turns out to be a torrent download, cancel it
// and send it to the torrent client.
// ---------------------------------------------------------------------------

let downloadsEnabled = DEFAULTS.interceptDownloads;

browser.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (!downloadsEnabled || details.method !== "GET" || details.statusCode !== 200) return {};
    // Leave the client's own web interface alone (its "export .torrent").
    try {
      if (serverOrigin && new URL(details.url).origin === serverOrigin) return {};
    } catch {
      return {};
    }

    let type = "";
    let disposition = "";
    for (const h of details.responseHeaders || []) {
      const name = h.name.toLowerCase();
      if (name === "content-type") type = h.value || "";
      else if (name === "content-disposition") disposition = h.value || "";
    }

    const isTorrent =
      /^application\/x-bittorrent/i.test(type.trim()) ||
      /\.torrent$/i.test(dispositionFilename(disposition));
    if (!isTorrent) return {};

    // The navigation is cancelled, so the page that started it is still there.
    const frameId = details.type === "main_frame" ? 0 : details.parentFrameId;
    send(details.url, details.tabId >= 0 ? { tabId: details.tabId, frameId } : null);
    return { cancel: true };
  },
  { urls: ["<all_urls>"], types: ["main_frame", "sub_frame"] },
  ["blocking", "responseHeaders"]
);

browser.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.interceptDownloads) downloadsEnabled = changes.interceptDownloads.newValue;
  if (changes.serverUrl) {
    getSettings().then((s) => installHeaderRewrite(s.serverUrl));
  }
  if (changes.showContextMenu || changes.client) {
    getSettings().then(updateMenu);
  }
});

getSettings().then((s) => {
  downloadsEnabled = s.interceptDownloads;
  installHeaderRewrite(s.serverUrl);
  updateMenu(s);
});

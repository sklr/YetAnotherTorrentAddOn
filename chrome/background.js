"use strict";

// Chrome (Manifest V3) service worker. It can be stopped at any time, so
// nothing important is kept in variables: pending work lives in
// chrome.storage.session.

importScripts("common.js", "clients.js");

const MENU_ID = "send-torrent";
const SELF_URL = chrome.runtime.getURL("");
const HEADER_RULE_ID = 1; // requests that change something (POST and the like)
const HEADER_RULE_GET_ID = 2; // GET requests carrying the mark below
const ICON = "icons/icon-128.png";

// ---------------------------------------------------------------------------
// CSRF workaround
//
// qBittorrent rejects API requests whose Origin/Referer don't match its own
// host, and requests from an extension carry a chrome-extension:// origin. A
// declarativeNetRequest rule rewrites those two headers, but only on requests
// this extension itself makes to the client's API.
//
// A rule can't tell an API request from the download of a .torrent that a site
// redirected to the client's address, and that one must not be rewritten. The
// download is always a GET, so: every other method is rewritten, and a GET
// only when its address carries a mark no site can know.
// ---------------------------------------------------------------------------

const API_MARK = "yatao_k";
const API_SECRET = randomHex(16); // new each time the service worker starts

function prepareApiRequest(url, init) {
  if ((init.method || "GET").toUpperCase() !== "GET") return [url, init];
  return [`${url}${url.includes("?") ? "&" : "?"}${API_MARK}=${API_SECRET}`, init];
}

let headerRuleFor = null; // server URL the rules are currently installed for

async function ensureHeaderRule(serverUrl) {
  if (headerRuleFor === serverUrl) return;

  const addRules = [];
  let server = null;
  try {
    server = new URL(serverUrl);
  } catch {
    // not configured yet
  }
  if (server && /^https?:$/.test(server.protocol)) {
    const action = {
      type: "modifyHeaders",
      requestHeaders: [
        { header: "Origin", operation: "set", value: server.origin },
        { header: "Referer", operation: "set", value: server.origin + "/" },
      ],
    };
    const common = { initiatorDomains: [chrome.runtime.id], resourceTypes: ["xmlhttprequest"] };
    addRules.push(
      {
        id: HEADER_RULE_ID,
        priority: 1,
        action,
        condition: {
          ...common,
          urlFilter: `|${server.origin}/`,
          requestMethods: ["post", "put", "patch", "delete"],
        },
      },
      {
        id: HEADER_RULE_GET_ID,
        priority: 1,
        action,
        condition: { ...common, urlFilter: `|${server.origin}/*${API_MARK}=${API_SECRET}` },
      }
    );
  }
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [HEADER_RULE_ID, HEADER_RULE_GET_ID],
    addRules,
  });
  headerRuleFor = serverUrl;
}

// ---------------------------------------------------------------------------
// qBittorrent Web API
// ---------------------------------------------------------------------------

async function qbFetch(settings, path, init = {}) {
  if (!settings.serverUrl) {
    throw new Error("No qBittorrent server configured. Open the extension's options.");
  }
  await ensureHeaderRule(settings.serverUrl);
  try {
    return await apiFetch(settings.serverUrl + path, {
      credentials: "include", // the session cookie lives in the browser's cookie jar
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

// The login worked but the request after it did not: the session cookie was
// not kept, or the Origin/Referer rewrite above did not apply.
const QB_REFUSED =
  "qBittorrent accepted the login but refused the request after it. " +
  "If Chrome blocks third-party cookies, allow them for the qBittorrent address.";

// Run a request, logging in and retrying once if the session is missing/expired.
async function authedFetch(settings, path, init) {
  let res = await qbFetch(settings, path, init);
  if (res.status === 401 || res.status === 403) {
    await login(settings);
    res = await qbFetch(settings, path, init);
    if (res.status === 401 || res.status === 403) throw new Error(QB_REFUSED);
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
// Chrome messages are JSON, so the file comes back base64-encoded.
async function fetchViaPage(url, source) {
  try {
    const r = await chrome.tabs.sendMessage(
      source.tabId,
      { type: "fetch", url },
      { frameId: source.frameId }
    );
    if (!r || !r.ok) return null;
    return { data: fromBase64(r.data).buffer, disposition: r.disposition };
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
  if (res.status === 401 || res.status === 403) throw new Error(QB_REFUSED);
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

let trSessionId = ""; // just a cache; a lost value costs one extra request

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
  await ensureHeaderRule(settings.serverUrl);
  return { settings, clientName, client: CLIENTS[settings.client] };
}

// Work out which client answers at the configured address.
async function detectClient(settings) {
  if (!settings.serverUrl) {
    throw new Error("Enter the address of your torrent client.");
  }
  await ensureHeaderRule(settings.serverUrl);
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
  await chrome.storage.local.set({ client: detected });
  const { settings, client } = await activeClient();
  return client.test(settings);
}

async function defaultSavePath() {
  const { settings, client } = await activeClient();
  return client.defaultSavePath(settings);
}

async function rememberPath(path) {
  if (!path) return;
  const { recentPaths = [] } = await chrome.storage.local.get("recentPaths");
  const next = [path, ...recentPaths.filter((p) => p !== path)].slice(0, RECENT_PATHS_MAX);
  await chrome.storage.local.set({ recentPaths: next });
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

function notify(title, message) {
  chrome.notifications.create({
    type: "basic",
    iconUrl: chrome.runtime.getURL(ICON),
    title,
    message,
  });
}

// ---------------------------------------------------------------------------
// Sending
//
// A job is { link, name, file } where file is the downloaded .torrent or null
// (magnet link, or a link the client has to fetch itself).
// ---------------------------------------------------------------------------

// Hand the job to the client and tell the user how it went.
async function complete(job, options) {
  const { settings, clientName, client } = await activeClient();
  const payload = job.file ? { file: job.file } : { url: job.link };
  const warning = await client.add(settings, payload, options);

  if (!job.file && !/^magnet:/i.test(job.link)) {
    notify(
      `Link passed to ${clientName}`,
      `The browser couldn't download ${job.name}, so ${clientName} will try the link itself. ` +
        "This fails if the site needs a login."
    );
  } else {
    notify(`Sent to ${clientName}`, warning ? `${job.name}\n\n${warning}` : job.name);
  }
}

// source: { tabId, frameId } of the page the link came from, if known.
// fromClick: the link was clicked on a page, which can still open it normally
// if it turns out to be an ordinary page.
async function send(link, source, fromClick = false) {
  try {
    const { settings, clientName } = await activeClient();
    checkLink(link, settings, clientName);
    const job = { link, name: describe(link), file: null };
    if (!/^magnet:/i.test(link)) {
      job.file = await fetchTorrentFile(link, source);
      if (job.file) job.name = job.file.name;
    }

    if (settings.askSavePath) {
      await openDialog(job, settings, clientName); // continues in "dialogResult"
    } else {
      await complete(job, { savePath: settings.savePath, priority: "normal" });
    }
    return { ok: true };
  } catch (e) {
    if (e.notTorrent && fromClick) return { ok: false, notTorrent: true };
    notify("Failed to add torrent", e.message);
    return { ok: false, message: e.message };
  }
}

// ---------------------------------------------------------------------------
// "Where to save?" dialog
//
// The job waits in chrome.storage.session while the dialog is open, because
// the service worker may be stopped before the user answers.
// ---------------------------------------------------------------------------

const jobKey = (id) => `job:${id}`;

async function openDialog(job, settings, clientName) {
  let defaultPath = "";
  try {
    defaultPath = await defaultSavePath();
  } catch {
    // no hint; a real connection problem is reported when the torrent is added
  }
  const stored = await chrome.storage.local.get("recentPaths");
  const recentPaths = (stored.recentPaths || []).slice(0, settings.recentPathsCount);

  const id = crypto.randomUUID();
  const record = {
    link: job.link,
    name: job.name,
    fileData: job.file ? bufferToBase64(await job.file.arrayBuffer()) : null,
    windowId: null,
    info: { name: job.name, clientName, initial: settings.savePath, defaultPath, recentPaths },
  };
  try {
    await chrome.storage.session.set({ [jobKey(id)]: record });
  } catch {
    // Too large for session storage: let the client fetch the link itself.
    record.fileData = null;
    await chrome.storage.session.set({ [jobKey(id)]: record });
  }

  try {
    const win = await chrome.windows.create({
      url: chrome.runtime.getURL(`dialog.html?id=${id}`),
      type: "popup",
      width: 580,
      height: 400, // the dialog resizes itself to fit its content
    });
    // Note the window, unless the dialog was answered in the meantime.
    if ((await chrome.storage.session.get(jobKey(id)))[jobKey(id)]) {
      record.windowId = win.id;
      await chrome.storage.session.set({ [jobKey(id)]: record });
    } else {
      chrome.windows.remove(win.id).catch(() => {});
    }
  } catch (e) {
    await chrome.storage.session.remove(jobKey(id));
    throw new Error(`Couldn't open the save folder dialog (${e.message})`);
  }
}

async function takeJob(id) {
  const key = jobKey(id);
  const record = (await chrome.storage.session.get(key))[key];
  if (record) await chrome.storage.session.remove(key);
  return record || null;
}

// The dialog was answered: savePath is a string, or anything else for cancel.
async function finishDialog(msg) {
  const record = await takeJob(msg.id);
  if (!record) return;
  try {
    if (typeof msg.savePath !== "string") return; // cancelled

    const options = {
      savePath: msg.savePath.trim(),
      priority: msg.priority in TR_PRIORITY ? msg.priority : "normal",
    };
    await rememberPath(options.savePath);

    const file = record.fileData
      ? new File([fromBase64(record.fileData)], record.name, { type: "application/x-bittorrent" })
      : null;
    await complete({ link: record.link, name: record.name, file }, options);
  } catch (e) {
    notify("Failed to add torrent", e.message);
  } finally {
    if (record.windowId !== null) chrome.windows.remove(record.windowId).catch(() => {});
  }
}

// Closing the dialog window counts as cancelling.
chrome.windows.onRemoved.addListener(async (windowId) => {
  const all = await chrome.storage.session.get(null);
  const stale = Object.keys(all).filter(
    (key) => key.startsWith("job:") && all[key].windowId === windowId
  );
  if (stale.length) await chrome.storage.session.remove(stale);
});

// ---------------------------------------------------------------------------
// Messages from the content script, the options page and the dialog
// ---------------------------------------------------------------------------

const HANDLERS = {
  async add(msg, sender) {
    if (typeof msg.url !== "string") return { ok: false, message: "No link." };
    return send(
      msg.url,
      sender.tab ? { tabId: sender.tab.id, frameId: sender.frameId || 0 } : null,
      true
    );
  },
  async dialogInit(msg) {
    const key = jobKey(msg.id);
    const record = (await chrome.storage.session.get(key))[key];
    return record ? record.info : null;
  },
  async dialogResult(msg) {
    await finishDialog(msg);
    return { ok: true };
  },
  async defaultSavePath() {
    return { ok: true, path: await defaultSavePath() };
  },
  async test() {
    return { ok: true, message: await testConnection() };
  },
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const handler = msg && Object.hasOwn(HANDLERS, msg.type) ? HANDLERS[msg.type] : null;
  if (!handler) return;
  // Content scripts may only ask to add a link; the rest is for our own pages.
  const fromSelf = sender.id === chrome.runtime.id && (sender.url || "").startsWith(SELF_URL);
  if (msg.type !== "add" && !fromSelf) return;
  handler(msg, sender).then(sendResponse, (e) => sendResponse({ ok: false, message: e.message }));
  return true; // the answer is sent asynchronously
});

// ---------------------------------------------------------------------------
// Torrent downloads served by scripts (dl.php?id=123 and the like)
//
// Such links can't be recognised from the URL. Chrome can't block a page load
// based on its response, so the download is allowed to start, recognised by
// its type or file name, cancelled, and sent to the torrent client instead.
// ---------------------------------------------------------------------------

chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  const url = item.finalUrl || item.url || "";
  const isTorrent =
    /^application\/x-bittorrent/i.test(item.mime || "") || /\.torrent$/i.test(item.filename || "");

  if (!isTorrent || !/^https?:/i.test(url) || item.byExtensionId === chrome.runtime.id) {
    suggest();
    return;
  }

  (async () => {
    let cancelled = false;
    try {
      const settings = await getSettings();
      if (!settings.interceptDownloads) {
        suggest();
        return;
      }
      await chrome.downloads.cancel(item.id);
      cancelled = true;
      await chrome.downloads.erase({ id: item.id }).catch(() => {});

      // The download doesn't say which tab started it; the active one is the
      // best guess, and a wrong guess just falls back to a direct download.
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      await send(url, tab ? { tabId: tab.id, frameId: 0 } : null);
    } catch (e) {
      // Never leave the download waiting for an answer.
      if (cancelled) notify("Failed to add torrent", e.message);
      else suggest();
    }
  })();
  return true; // suggest() may be called asynchronously
});

// ---------------------------------------------------------------------------
// Context menu and toolbar button
// ---------------------------------------------------------------------------

async function applyUi() {
  const settings = await getSettings();
  const clientName = CLIENT_NAMES[settings.client];
  chrome.action.setTitle({ title: `Open ${clientName}` });
  await chrome.contextMenus.removeAll();
  await new Promise((resolve) => {
    chrome.contextMenus.create(
      {
        id: MENU_ID,
        title: `Send to ${clientName}`,
        contexts: ["link"],
        visible: settings.showContextMenu,
      },
      () => {
        void chrome.runtime.lastError;
        resolve();
      }
    );
  });
}

// One at a time, so two quick changes can't leave the older title behind.
let uiQueue = Promise.resolve();

function refreshUi() {
  uiQueue = uiQueue.then(applyUi).catch(() => {});
}

chrome.runtime.onInstalled.addListener(refreshUi);
chrome.runtime.onStartup.addListener(refreshUi);

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && (changes.showContextMenu || changes.client)) refreshUi();
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== MENU_ID || !info.linkUrl) return;
  send(info.linkUrl, tab ? { tabId: tab.id, frameId: info.frameId || 0 } : null);
});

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
chrome.action.onClicked.addListener(async () => {
  const settings = await getSettings();
  const url = settings.configured ? clientUiUrl(settings) : "";
  if (!/^https?:\/\//i.test(url)) {
    chrome.runtime.openOptionsPage();
    return;
  }
  chrome.tabs.create({ url }).catch(() => chrome.runtime.openOptionsPage());
});

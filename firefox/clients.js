"use strict";

// Helpers shared by both browsers, and the torrent clients other than
// qBittorrent and Transmission.
//
// This file is identical in firefox/ and chrome/. It is loaded before
// background.js and uses bufferToBase64() and prepareApiRequest() from there.
//
// Every client offers:
//   add(settings, payload, { savePath, priority }) -> warning text or ""
//       payload is { file } (a .torrent File) or { url } (magnet or http link)
//   test(settings)            -> "Connected to ..." text
//   defaultSavePath(settings) -> the client's default download folder or ""
//   probe(settings)           -> true if this client answers at the address
//   uiUrl(settings)           -> address of the client's own web interface

const API_TIMEOUT = 20000; // ms; an unanswered request must not hang a send
const PROBE_TIMEOUT = 8000; // while working out which client is at an address
const DOWNLOAD_TIMEOUT = 25000; // fetching a .torrent from a site
const MAX_TORRENT_BYTES = 32 * 1024 * 1024;

function randomHex(bytes) {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) =>
    b.toString(16).padStart(2, "0")
  ).join("");
}

// fetch() that gives up after `ms`, also while the body is still arriving.
async function timedFetch(url, init = {}, ms = API_TIMEOUT) {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (e) {
    if (controller.signal.aborted) {
      throw new Error(`no answer within ${Math.round(ms / 1000)} seconds`);
    }
    throw e;
  }
}

// A request to the torrent client's API. prepareApiRequest() (background.js)
// marks it, so that only these requests get the client's own Origin/Referer.
function apiFetch(url, init = {}, ms = API_TIMEOUT) {
  const [markedUrl, markedInit] = prepareApiRequest(url, init);
  return timedFetch(markedUrl, markedInit, ms);
}

// Refuse links that must never be fetched or handed to the client: anything
// that is not a magnet or web link, and links to the client's own address
// (a page could otherwise make the extension call the client's API).
function checkLink(link, settings, clientName) {
  if (/^magnet:/i.test(link)) return;
  if (!/^https?:\/\//i.test(link)) {
    throw new Error("Only magnet links and http(s) links can be sent.");
  }
  let sameServer = false;
  try {
    sameServer = new URL(link).origin === new URL(settings.serverUrl).origin;
  } catch {
    // an unparsable address is refused by the fetch itself
  }
  if (sameServer) throw new Error(`That link points at ${clientName} itself.`);
}

function basicAuth(settings) {
  if (!settings.username && !settings.password) return {};
  const login = new TextEncoder().encode(`${settings.username}:${settings.password}`);
  return { Authorization: "Basic " + bufferToBase64(login) };
}

async function reach(clientName, settings, url, init = {}) {
  try {
    return await apiFetch(url, { cache: "no-store", ...init }, settings.timeoutMs);
  } catch (e) {
    throw new Error(`Can't reach ${clientName} at ${settings.serverUrl} (${e.message})`);
  }
}

function tagList(settings) {
  return settings.tags
    .split(",")
    .map((tag) => tag.trim())
    .filter(Boolean);
}

function isMagnet(url) {
  return /^magnet:/i.test(url);
}

async function fileBase64(file) {
  return bufferToBase64(await file.arrayBuffer());
}

// ---------------------------------------------------------------------------
// Deluge (JSON-RPC of the web UI; password only)
// ---------------------------------------------------------------------------

let delugeRequestId = 0;

async function delugeCall(settings, method, params = []) {
  const res = await reach("Deluge", settings, settings.serverUrl + "/json", {
    method: "POST",
    credentials: "include", // the web UI keeps its session in a cookie
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ method, params, id: ++delugeRequestId }),
  });
  if (!res.ok) throw new Error(`Deluge returned HTTP ${res.status}.`);
  let body;
  try {
    body = await res.json();
  } catch {
    throw new Error("That address didn't answer like a Deluge web UI.");
  }
  if (body.error) throw new Error(`Deluge: ${body.error.message || "request failed"}`);
  return body.result;
}

// Log in to the web UI and make sure it is connected to a Deluge daemon.
async function delugeSession(settings) {
  if (!(await delugeCall(settings, "auth.check_session"))) {
    if (!(await delugeCall(settings, "auth.login", [settings.password]))) {
      throw new Error("Deluge rejected the password.");
    }
  }
  if (!(await delugeCall(settings, "web.connected"))) {
    const hosts = await delugeCall(settings, "web.get_hosts");
    if (!hosts || !hosts.length) {
      throw new Error("The Deluge web UI has no daemon to connect to.");
    }
    // The first daemon in the list may be offline; take the first that connects.
    let connected = false;
    for (const host of hosts) {
      try {
        await delugeCall(settings, "web.connect", [host[0]]);
        connected = await delugeCall(settings, "web.connected");
      } catch {
        connected = false;
      }
      if (connected) break;
    }
    if (!connected) throw new Error("The Deluge web UI could not connect to a daemon.");
  }
}

async function delugeAdd(settings, payload, { savePath, priority }) {
  await delugeSession(settings);
  const options = { add_paused: settings.startPaused };
  if (savePath) options.download_location = savePath;

  let id;
  if (payload.file) {
    id = await delugeCall(settings, "core.add_torrent_file", [
      payload.file.name,
      await fileBase64(payload.file),
      options,
    ]);
  } else if (isMagnet(payload.url)) {
    id = await delugeCall(settings, "core.add_torrent_magnet", [payload.url, options]);
  } else {
    id = await delugeCall(settings, "core.add_torrent_url", [payload.url, options]);
  }
  if (!id) throw new Error("Deluge did not add the torrent. It may already be in the list.");

  const warnings = [];
  if (priority !== "normal") {
    try {
      await delugeCall(settings, priority === "high" ? "core.queue_top" : "core.queue_bottom", [[id]]);
    } catch {
      warnings.push("The priority could not be set.");
    }
  }

  // Deluge has one label per torrent, and only with its Label plugin.
  const tag = tagList(settings)[0];
  if (tag) {
    const label = tag.toLowerCase().replace(/[^a-z0-9_-]/g, "_");
    try {
      await delugeCall(settings, "label.add", [label]).catch(() => {}); // exists already
      await delugeCall(settings, "label.set_torrent", [id, label]);
    } catch {
      warnings.push("The label could not be set (is Deluge's Label plugin enabled?).");
    }
  }
  return warnings.join(" ");
}

async function delugeTest(settings) {
  await delugeSession(settings);
  let version = "";
  // Deluge 2 has daemon.get_version, Deluge 1.3 has daemon.info.
  for (const method of ["daemon.get_version", "daemon.info"]) {
    try {
      version = await delugeCall(settings, method);
      if (version) break;
    } catch {
      // not in this version; the connection itself is fine
    }
  }
  return `Connected to Deluge ${typeof version === "string" ? version : ""}`.trim();
}

async function delugeDefaultSavePath(settings) {
  await delugeSession(settings);
  return (await delugeCall(settings, "core.get_config_value", ["download_location"])) || "";
}

async function delugeProbe(settings) {
  const res = await reach("Deluge", settings, settings.serverUrl + "/json", {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ method: "auth.check_session", params: [], id: 1 }),
  });
  if (!res.ok) return false;
  try {
    const body = await res.json();
    return body !== null && typeof body === "object" && "result" in body && "error" in body;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// aria2 (JSON-RPC; the secret token goes in the password field)
// ---------------------------------------------------------------------------

function aria2Endpoint(settings) {
  return /\/jsonrpc$/i.test(settings.serverUrl) ? settings.serverUrl : settings.serverUrl + "/jsonrpc";
}

async function aria2Post(settings, method, params) {
  const res = await reach("aria2", settings, aria2Endpoint(settings), {
    method: "POST",
    credentials: "omit",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: "yatao", method: `aria2.${method}`, params }),
  });
  try {
    return await res.json(); // aria2 sends JSON for errors too
  } catch {
    return null;
  }
}

async function aria2Call(settings, method, params = []) {
  const token = settings.password ? [`token:${settings.password}`] : [];
  const body = await aria2Post(settings, method, [...token, ...params]);
  if (!body || body.jsonrpc !== "2.0") {
    throw new Error("That address didn't answer like an aria2 RPC server.");
  }
  if (body.error) {
    if (/unauthorized/i.test(body.error.message || "")) {
      throw new Error("aria2 rejected the secret token. Enter it in the password field.");
    }
    throw new Error(`aria2: ${body.error.message || "request failed"}`);
  }
  return body.result;
}

async function aria2Add(settings, payload, { savePath, priority }) {
  const options = {};
  if (savePath) options.dir = savePath;
  if (settings.startPaused) options.pause = "true";

  // aria2's priority is the position in its download queue, given when adding:
  // 0 is the front, and leaving it out puts the download at the end.
  const position = priority === "high" ? [0] : [];

  if (!payload.file) {
    await aria2Call(settings, "addUri", [[payload.url], options, ...position]);
    return "";
  }
  try {
    await aria2Call(settings, "addTorrent", [await fileBase64(payload.file), [], options, ...position]);
  } catch (e) {
    // aria2 drops requests larger than its --rpc-max-request-size (2M by default).
    if (payload.file.size > 1400000 && /can't reach/i.test(e.message)) {
      throw new Error(`${e.message} This torrent file may be too large for aria2's rpc-max-request-size.`);
    }
    throw e;
  }
  return "";
}

async function aria2Test(settings) {
  const info = await aria2Call(settings, "getVersion");
  return `Connected to aria2 ${info.version || ""}`.trim();
}

async function aria2DefaultSavePath(settings) {
  return (await aria2Call(settings, "getGlobalOption")).dir || "";
}

async function aria2Probe(settings) {
  // Other JSON-RPC servers live at /jsonrpc too, so look for aria2's own
  // answers: a version, or its "Unauthorized" error when a token is needed.
  const body = await aria2Post(settings, "getVersion", []);
  if (!body || body.jsonrpc !== "2.0") return false;
  if (body.result && typeof body.result.version === "string") return true;
  return Boolean(body.error) && /unauthorized/i.test(body.error.message || "");
}

// ---------------------------------------------------------------------------
// rTorrent (XML-RPC, directly or through ruTorrent's httprpc plugin)
// ---------------------------------------------------------------------------

const rtEndpoints = new Map(); // server address -> working XML-RPC address

function xmlEscape(text) {
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function xmlUnescape(text) {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

// params: strings, or { base64 } for binary data.
function xmlRpcBody(method, params) {
  const values = params.map((p) =>
    p !== null && typeof p === "object"
      ? `<param><value><base64>${p.base64}</base64></value></param>`
      : `<param><value><string>${xmlEscape(p)}</string></value></param>`
  );
  return `<?xml version="1.0"?><methodCall><methodName>${method}</methodName><params>${values.join("")}</params></methodCall>`;
}

function rtPost(settings, endpoint, method, params) {
  return reach("rTorrent", settings, endpoint, {
    method: "POST",
    credentials: "omit",
    headers: { "Content-Type": "text/xml", ...basicAuth(settings) },
    body: xmlRpcBody(method, params),
  });
}

// The XML-RPC address differs between setups, so try the usual places.
async function rtFindEndpoint(settings) {
  const base = settings.serverUrl;
  if (rtEndpoints.has(base)) return { endpoint: rtEndpoints.get(base) };

  const candidates = /\/(RPC2|action\.php)$/i.test(base)
    ? [base]
    : [base + "/RPC2", base + "/plugins/httprpc/action.php", base + "/rutorrent/plugins/httprpc/action.php"];

  let unauthorized = false;
  let reached = false;
  for (const endpoint of candidates) {
    let res;
    try {
      res = await rtPost(settings, endpoint, "system.client_version", []);
    } catch {
      continue;
    }
    reached = true;
    if (res.status === 401) {
      unauthorized = true;
      continue;
    }
    if (!res.ok) continue;
    // Other XML-RPC servers answer at /RPC2 too: require a version, not a fault.
    const text = await res.text();
    if (/<methodResponse>/.test(text) && !/<fault>/.test(text) && /<string>\s*\d+\.\d+/.test(text)) {
      rtEndpoints.set(base, endpoint);
      return { endpoint };
    }
  }
  return { endpoint: null, unauthorized, reached };
}

async function rtCall(settings, method, params = []) {
  const found = await rtFindEndpoint(settings);
  if (!found.endpoint) {
    if (found.unauthorized) throw new Error("rTorrent's web server rejected the username or password.");
    if (!found.reached) throw new Error(`Can't reach rTorrent at ${settings.serverUrl}.`);
    throw new Error(`No rTorrent XML-RPC address found at ${settings.serverUrl}.`);
  }

  const res = await rtPost(settings, found.endpoint, method, params);
  if (res.status === 401) throw new Error("rTorrent's web server rejected the username or password.");
  if (!res.ok) throw new Error(`rTorrent returned HTTP ${res.status}.`);

  const text = await res.text();
  if (/<fault>/.test(text)) {
    const fault = /<name>faultString<\/name>\s*<value>(?:<string>)?([\s\S]*?)(?:<\/string>)?<\/value>/.exec(text);
    throw new Error(`rTorrent: ${fault ? xmlUnescape(fault[1]) : "request failed"}`);
  }
  const value = /<(string|i4|i8|int)>([\s\S]*?)<\/\1>/.exec(text);
  return value ? xmlUnescape(value[2]) : "";
}

const RT_PRIORITY = { low: 1, normal: 2, high: 3 };

async function rtAdd(settings, payload, { savePath, priority }) {
  // Commands rTorrent runs on the new torrent.
  const commands = [];
  if (savePath) commands.push(`d.directory.set="${savePath.replace(/(["\\])/g, "\\$1")}"`);
  if (priority !== "normal") commands.push(`d.priority.set=${RT_PRIORITY[priority]}`);
  const tag = tagList(settings)[0];
  if (tag) commands.push(`d.custom1.set="${encodeURIComponent(tag)}"`); // ruTorrent's label

  if (payload.file) {
    const method = settings.startPaused ? "load.raw" : "load.raw_start";
    try {
      await rtCall(settings, method, ["", { base64: await fileBase64(payload.file) }, ...commands]);
    } catch (e) {
      // rTorrent refuses XML-RPC requests over network.xmlrpc.size_limit (512 KB by default).
      if (payload.file.size > 380000) {
        throw new Error(`${e.message} This torrent file may be over rTorrent's network.xmlrpc.size_limit.`);
      }
      throw e;
    }
  } else {
    const method = settings.startPaused ? "load.normal" : "load.start";
    await rtCall(settings, method, ["", payload.url, ...commands]);
  }
  return "";
}

async function rtTest(settings) {
  return `Connected to rTorrent ${await rtCall(settings, "system.client_version")}`.trim();
}

function rtDefaultSavePath(settings) {
  return rtCall(settings, "directory.default");
}

async function rtProbe(settings) {
  return Boolean((await rtFindEndpoint(settings)).endpoint);
}

// ---------------------------------------------------------------------------
// Flood (JSON API with a login cookie)
// ---------------------------------------------------------------------------

function floodFetch(settings, path, method = "GET", data) {
  const init = { method, credentials: "include" };
  if (data !== undefined) {
    init.headers = { "Content-Type": "application/json" };
    init.body = JSON.stringify(data);
  }
  return reach("Flood", settings, settings.serverUrl + "/api" + path, init);
}

async function floodLogin(settings) {
  const res = await floodFetch(settings, "/auth/authenticate", "POST", {
    username: settings.username,
    password: settings.password,
  });
  if (!res.ok) throw new Error("Flood rejected the username or password.");
}

// Run a request, logging in and retrying once if there is no session.
async function floodRequest(settings, path, method, data) {
  let res = await floodFetch(settings, path, method, data);
  if (res.status === 401) {
    await floodLogin(settings);
    res = await floodFetch(settings, path, method, data);
  }
  if (!res.ok) {
    let detail = "";
    try {
      detail = (await res.json()).message || "";
    } catch {
      // no readable error body
    }
    throw new Error(`Flood returned HTTP ${res.status}. ${detail}`.trim());
  }
  return res;
}

async function floodDefaultSavePath(settings) {
  const res = await floodRequest(settings, "/client/settings");
  return (await res.json()).directoryDefault || "";
}

const FLOOD_PRIORITY = { low: 1, normal: 2, high: 3 };

async function floodAdd(settings, payload, { savePath, priority }) {
  // Without a destination Flood picks the folder itself (per tag, or its default).
  const data = { tags: tagList(settings), start: !settings.startPaused };
  if (savePath) data.destination = savePath;
  const res = payload.file
    ? await floodRequest(settings, "/torrents/add-files", "POST", {
        ...data,
        files: [await fileBase64(payload.file)],
      })
    : await floodRequest(settings, "/torrents/add-urls", "POST", { ...data, urls: [payload.url] });

  if (priority === "normal") return "";
  // Newer versions answer with the hashes of the added torrents.
  let hashes = [];
  try {
    const body = await res.json();
    if (Array.isArray(body)) hashes = body.filter((h) => typeof h === "string");
  } catch {
    // older versions send no body
  }
  if (!hashes.length) return "The priority was not set: Flood did not report the new torrent.";
  try {
    await floodRequest(settings, "/torrents/priority", "PATCH", {
      hashes,
      priority: FLOOD_PRIORITY[priority],
    });
  } catch {
    return "The priority could not be set.";
  }
  return "";
}

async function floodTest(settings) {
  await floodLogin(settings); // always log in, so wrong credentials are reported
  await floodRequest(settings, "/client/settings");
  return "Connected to Flood";
}

async function floodProbe(settings) {
  const res = await floodFetch(settings, "/auth/verify");
  if (res.ok) {
    try {
      const body = await res.json();
      return body !== null && typeof body === "object" && ("initialUser" in body || "username" in body);
    } catch {
      return false;
    }
  }
  // Without a session Flood answers 401 with its settings in a JSON body.
  if (res.status !== 401 || res.headers.get("WWW-Authenticate")) return false;
  try {
    const body = await res.json();
    return body !== null && typeof body === "object" && "configs" in body;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// µTorrent / BitTorrent (token-based web UI)
// ---------------------------------------------------------------------------

function utBase(settings) {
  return settings.serverUrl.replace(/\/gui$/i, "") + "/gui/";
}

function utFetch(settings, pathAndQuery, init = {}) {
  return reach("µTorrent", settings, utBase(settings) + pathAndQuery, {
    credentials: "include", // the token is tied to a cookie
    ...init,
    headers: basicAuth(settings),
  });
}

function utTokenFrom(html) {
  const match = /<div[^>]*id=['"]token['"][^>]*>([^<]+)<\/div>/i.exec(html);
  return match ? match[1] : "";
}

async function utAction(settings, query, init) {
  const tokenRes = await utFetch(settings, "token.html");
  if (tokenRes.status === 401) throw new Error("µTorrent rejected the username or password.");
  if (!tokenRes.ok) throw new Error(`µTorrent returned HTTP ${tokenRes.status}.`);
  const token = utTokenFrom(await tokenRes.text());
  if (!token) throw new Error("That address didn't answer like a µTorrent web UI.");

  const res = await utFetch(settings, `?token=${encodeURIComponent(token)}&${query}`, init);
  if (!res.ok) throw new Error(`µTorrent returned HTTP ${res.status}.`);
  let body = {};
  try {
    body = await res.json();
  } catch {
    // some actions answer with an empty body
  }
  if (body.error) throw new Error(`µTorrent: ${body.error}`);
  return body;
}

async function utDirs(settings) {
  return (await utAction(settings, "action=list-dirs"))["download-dirs"] || [];
}

// µTorrent only saves into the folders set up in its own preferences, chosen
// by index, optionally with a subfolder. Returns the query for the folder, or
// null if the path is not inside any of them.
function utDirQuery(dirs, savePath) {
  const norm = (p) => p.replace(/[\\/]+$/, "").toLowerCase();
  const wanted = norm(savePath);
  for (let i = 0; i < dirs.length; i++) {
    const dir = norm(dirs[i].path || "");
    if (!dir) continue;
    if (wanted === dir) return `&download_dir=${i}`;
    if (wanted.startsWith(dir) && /[\\/]/.test(wanted[dir.length])) {
      const sub = savePath.replace(/[\\/]+$/, "").slice(dir.length + 1);
      return `&download_dir=${i}&path=${encodeURIComponent(sub)}`;
    }
  }
  return null;
}

async function utAdd(settings, payload, { savePath, priority }) {
  const warnings = [];
  let dirQuery = "";
  if (savePath) {
    dirQuery = utDirQuery(await utDirs(settings), savePath);
    if (dirQuery === null) {
      dirQuery = "";
      warnings.push("The folder was not used: µTorrent only saves into the folders set in its preferences.");
    }
  }

  if (payload.file) {
    const form = new FormData();
    form.append("torrent_file", payload.file, payload.file.name);
    await utAction(settings, `action=add-file${dirQuery}`, { method: "POST", body: form });
  } else {
    await utAction(settings, `action=add-url&s=${encodeURIComponent(payload.url)}${dirQuery}`);
  }

  if (priority !== "normal") warnings.push("µTorrent cannot set a priority when adding.");
  if (settings.startPaused) warnings.push("µTorrent cannot add paused; the torrent was started.");
  return warnings.join(" ");
}

async function utTest(settings) {
  const info = await utAction(settings, "action=getsettings");
  return info.build ? `Connected to µTorrent (build ${info.build})` : "Connected to µTorrent";
}

async function utDefaultSavePath(settings) {
  const dirs = await utDirs(settings);
  return (dirs[0] && dirs[0].path) || "";
}

async function utProbe(settings) {
  const res = await utFetch(settings, "token.html");
  // Not just "torrent": a ruTorrent site behind a login must not match.
  if (res.status === 401) {
    return /realm="?\s*(u|µ|bit)torrent/i.test(res.headers.get("WWW-Authenticate") || "");
  }
  return res.ok && Boolean(utTokenFrom(await res.text()));
}

// ---------------------------------------------------------------------------
// Synology Download Station (DSM Web API)
// ---------------------------------------------------------------------------

const synoSessions = new Map(); // server address -> { paths, sid }

const SYNO_LOGIN_ERRORS = {
  400: "Synology rejected the username or password.",
  401: "This Synology account is disabled.",
  402: "This Synology account is not allowed to use Download Station.",
  403: "This Synology account uses two-step verification, which is not supported.",
  404: "This Synology account uses two-step verification, which is not supported.",
  406: "This Synology account uses two-step verification, which is not supported.",
};

function synoErrorCode(body) {
  return typeof body.error === "number" ? body.error : body.error && body.error.code;
}

// The version to ask for: the highest one we know how to use that the NAS has.
function synoVersion(session, api, wanted) {
  const max = Number(session.paths[api] && session.paths[api].maxVersion) || 1;
  return String(Math.min(max, wanted));
}

const SYNO_ERRORS = {
  105: "this account is not allowed to use Download Station",
  400: "the upload failed",
  401: "the task limit is reached",
  402: "the destination folder is not allowed",
  403: "the destination folder does not exist",
  406: "no default destination is set in Download Station",
  408: "the file does not exist",
};

async function synoRequest(settings, cgiPath, fields, file) {
  let body;
  if (file) {
    body = new FormData();
    for (const [key, value] of Object.entries(fields)) body.append(key, value);
    body.append("file", file, file.name); // must be the last field
  } else {
    body = new URLSearchParams(fields);
  }
  const res = await reach("Download Station", settings, `${settings.serverUrl}/webapi/${cgiPath}`, {
    method: "POST",
    credentials: "omit",
    body,
  });
  if (!res.ok) throw new Error(`Synology returned HTTP ${res.status}.`);
  try {
    return await res.json();
  } catch {
    throw new Error("That address didn't answer like a Synology NAS.");
  }
}

// Ask the NAS where its APIs live; this also tells us it is a Synology.
async function synoPaths(settings) {
  const body = await synoRequest(settings, "query.cgi", {
    api: "SYNO.API.Info",
    version: "1",
    method: "query",
    query: "SYNO.API.Auth,SYNO.DownloadStation.Task,SYNO.DownloadStation.Info",
  });
  if (!body.success || !body.data || !body.data["SYNO.API.Auth"]) {
    throw new Error("That address didn't answer like a Synology NAS.");
  }
  if (!body.data["SYNO.DownloadStation.Task"]) {
    throw new Error("Download Station is not installed on this Synology NAS.");
  }
  return body.data;
}

async function synoLogin(settings, session) {
  const authMax = Number(session.paths["SYNO.API.Auth"].maxVersion) || 2;
  const body = await synoRequest(settings, session.paths["SYNO.API.Auth"].path, {
    api: "SYNO.API.Auth",
    version: authMax >= 7 ? "6" : String(Math.min(authMax, 2)), // DSM 7 : DSM 6
    method: "login",
    account: settings.username,
    passwd: settings.password,
    session: "DownloadStation",
    format: "sid",
  });
  if (!body.success) {
    throw new Error(SYNO_LOGIN_ERRORS[synoErrorCode(body)] || SYNO_LOGIN_ERRORS[400]);
  }
  session.sid = body.data.sid;
}

async function synoCall(settings, api, method, params = {}, file, wantedVersion = 1) {
  let session = synoSessions.get(settings.serverUrl);
  if (!session) {
    session = { paths: await synoPaths(settings), sid: null };
    synoSessions.set(settings.serverUrl, session);
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    if (!session.sid) await synoLogin(settings, session);
    const body = await synoRequest(
      settings,
      session.paths[api].path,
      { api, version: synoVersion(session, api, wantedVersion), method, ...params, _sid: session.sid },
      file
    );
    if (body.success) return body.data || {};

    const code = synoErrorCode(body);
    if (attempt === 0 && [106, 107, 119].includes(code)) {
      session.sid = null; // the session ran out; log in again
      continue;
    }
    throw new Error(`Download Station: ${SYNO_ERRORS[code] || `error ${code}`}.`);
  }
  throw new Error("Download Station kept rejecting the session.");
}

async function synoAdd(settings, payload, { savePath, priority }) {
  const params = {};
  // Destinations are shared-folder paths without a leading slash.
  const destination = savePath.replace(/^[\\/]+/, "");
  if (destination) params.destination = destination;

  // A destination needs version 2 of the API for files and 3 for links.
  if (payload.file) {
    await synoCall(settings, "SYNO.DownloadStation.Task", "create", params, payload.file, 2);
  } else {
    // Several links are separated by commas, so one in the link is escaped.
    const uri = payload.url.replace(/,/g, "%2C");
    await synoCall(settings, "SYNO.DownloadStation.Task", "create", { ...params, uri }, undefined, 3);
  }

  const warnings = [];
  if (priority !== "normal") warnings.push("Download Station cannot set a priority.");
  if (settings.startPaused) warnings.push("Download Station cannot add paused; the task was started.");
  return warnings.join(" ");
}

async function synoTest(settings) {
  synoSessions.delete(settings.serverUrl); // always log in, so wrong credentials are reported
  const info = await synoCall(settings, "SYNO.DownloadStation.Info", "getinfo");
  return `Connected to Download Station ${info.version_string || ""}`.trim();
}

async function synoDefaultSavePath(settings) {
  // default_destination comes with version 2, and only for administrators.
  const config = await synoCall(settings, "SYNO.DownloadStation.Info", "getconfig", {}, undefined, 2);
  return config.default_destination || "";
}

async function synoProbe(settings) {
  try {
    await synoPaths(settings);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Registry, in the order the clients are probed during detection: the most
// recognisable answers first, the vaguest (Flood) last.
// ---------------------------------------------------------------------------

const EXTRA_CLIENTS = {
  synology: {
    add: synoAdd,
    test: synoTest,
    defaultSavePath: synoDefaultSavePath,
    probe: synoProbe,
    uiUrl: (settings) => settings.serverUrl + "/",
  },
  utorrent: {
    add: utAdd,
    test: utTest,
    defaultSavePath: utDefaultSavePath,
    probe: utProbe,
    uiUrl: utBase,
  },
  deluge: {
    add: delugeAdd,
    test: delugeTest,
    defaultSavePath: delugeDefaultSavePath,
    probe: delugeProbe,
    uiUrl: (settings) => settings.serverUrl + "/",
  },
  aria2: {
    add: aria2Add,
    test: aria2Test,
    defaultSavePath: aria2DefaultSavePath,
    probe: aria2Probe,
    uiUrl: (settings) => settings.serverUrl.replace(/\/jsonrpc$/i, "") + "/",
  },
  rtorrent: {
    add: rtAdd,
    test: rtTest,
    defaultSavePath: rtDefaultSavePath,
    probe: rtProbe,
    uiUrl: (settings) => settings.serverUrl.replace(/\/(RPC2|plugins\/httprpc\/action\.php)$/i, "") + "/",
  },
  flood: {
    add: floodAdd,
    test: floodTest,
    defaultSavePath: floodDefaultSavePath,
    probe: floodProbe,
    uiUrl: (settings) => settings.serverUrl + "/",
  },
};

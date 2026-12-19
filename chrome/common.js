"use strict";

// Shared by the service worker and the options page.
const CLIENT_NAMES = {
  qbittorrent: "qBittorrent",
  transmission: "Transmission",
  deluge: "Deluge",
  rtorrent: "rTorrent",
  flood: "Flood",
  aria2: "aria2",
  utorrent: "µTorrent",
  synology: "Download Station",
};

// Which client is in use is not a setting: it is detected from the server
// address on "Save & test" and stored under the `client` key.
const DEFAULT_CLIENT = "qbittorrent";

const DEFAULTS = {
  serverUrl: "http://localhost:8080",
  username: "admin",
  password: "",
  category: "",
  savePath: "",
  tags: "",
  startPaused: false,
  interceptClicks: true,
  interceptDownloads: true,
  showContextMenu: true,
  askSavePath: false,
  recentPathsCount: 10,
};

// How many recent folders are remembered; the setting above only limits how
// many of them the dialog shows.
const RECENT_PATHS_MAX = 50;

// ---------------------------------------------------------------------------
// Credential encryption
//
// The username and password are stored AES-GCM encrypted. The key is generated
// once, marked non-extractable and kept in IndexedDB, apart from the settings.
// ---------------------------------------------------------------------------

const CREDENTIAL_KEYS = ["username", "password"];

function toBase64(bytes) {
  const view = new Uint8Array(bytes);
  let binary = "";
  for (let i = 0; i < view.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, view.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function fromBase64(text) {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

function idbRequest(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function credentialKey() {
  const open = indexedDB.open("keys", 1);
  open.onupgradeneeded = () => open.result.createObjectStore("keys");
  const db = await idbRequest(open);
  try {
    const existing = await idbRequest(db.transaction("keys").objectStore("keys").get("credentials"));
    if (existing) return existing;

    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
      "encrypt",
      "decrypt",
    ]);
    await idbRequest(db.transaction("keys", "readwrite").objectStore("keys").put(key, "credentials"));
    return key;
  } finally {
    db.close();
  }
}

async function encryptCredentials(credentials) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    await credentialKey(),
    new TextEncoder().encode(JSON.stringify(credentials))
  );
  return { v: 1, iv: toBase64(iv), data: toBase64(data) };
}

async function decryptCredentials(box) {
  const data = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromBase64(box.iv) },
    await credentialKey(),
    fromBase64(box.data)
  );
  return JSON.parse(new TextDecoder().decode(data));
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

async function saveSettings(settings) {
  const plain = {};
  const credentials = {};
  for (const key of Object.keys(DEFAULTS)) {
    if (CREDENTIAL_KEYS.includes(key)) credentials[key] = settings[key];
    else plain[key] = settings[key];
  }
  plain.credentials = await encryptCredentials(credentials);
  await chrome.storage.local.set(plain);
  await chrome.storage.local.remove(CREDENTIAL_KEYS); // never leave plaintext behind
}

// Returns the settings with decrypted credentials. If the stored credentials
// can't be decrypted (the key was lost, or the data was copied from another
// profile), `credentialsError` is set and they come back empty.
async function getSettings() {
  const stored = await chrome.storage.local.get(null);
  const s = { ...DEFAULTS, ...stored };
  delete s.credentials;

  if (stored.credentials) {
    try {
      Object.assign(s, await decryptCredentials(stored.credentials));
    } catch {
      s.username = "";
      s.password = "";
      s.credentialsError = true;
    }
  }

  // Download catching used to be part of the click option; keep that choice.
  if (!("interceptDownloads" in stored)) s.interceptDownloads = s.interceptClicks;
  // False until the options have been saved once (the address is a default).
  s.configured = "serverUrl" in stored;
  if (!(s.client in CLIENT_NAMES)) s.client = DEFAULT_CLIENT;
  const count = Math.trunc(Number(s.recentPathsCount));
  s.recentPathsCount = Number.isFinite(count)
    ? Math.min(Math.max(count, 0), RECENT_PATHS_MAX)
    : DEFAULTS.recentPathsCount;
  s.serverUrl = String(s.serverUrl).trim().replace(/\/+$/, "");
  return s;
}

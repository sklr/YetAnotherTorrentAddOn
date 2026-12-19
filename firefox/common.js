"use strict";

// Shared by the background page and the options page.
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
// The username and password are stored AES-GCM encrypted. The key is derived
// from this extension's internal UUID, which Firefox generates randomly for
// each profile and keeps outside the extension's storage. This keeps the
// credentials from being read straight out of the storage file; it is not
// protection against someone who has the whole profile.
// ---------------------------------------------------------------------------

const CREDENTIAL_KEYS = ["username", "password"];

function toBase64(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)));
}

function fromBase64(text) {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

async function credentialKey(salt) {
  const profileId = new URL(browser.runtime.getURL("")).host;
  const material = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(profileId),
    "PBKDF2",
    false,
    ["deriveKey"]
  );
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations: 200000, hash: "SHA-256" },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

async function encryptCredentials(credentials) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    await credentialKey(salt),
    new TextEncoder().encode(JSON.stringify(credentials))
  );
  return { v: 1, salt: toBase64(salt), iv: toBase64(iv), data: toBase64(data) };
}

async function decryptCredentials(box) {
  const data = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromBase64(box.iv) },
    await credentialKey(fromBase64(box.salt)),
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
  await browser.storage.local.set(plain);
  await browser.storage.local.remove(CREDENTIAL_KEYS); // never leave plaintext behind
}

// Returns the settings with decrypted credentials. If the stored credentials
// can't be decrypted (the extension was reinstalled, or the data was copied
// from another profile), `credentialsError` is set and they come back empty.
async function getSettings() {
  const stored = await browser.storage.local.get(null);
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
  } else if (CREDENTIAL_KEYS.some((key) => key in stored)) {
    // Plaintext left by an earlier version: encrypt it now.
    await saveSettings(s);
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

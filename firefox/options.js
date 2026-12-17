"use strict";

const form = document.getElementById("form");
const status = document.getElementById("status");

function field(key) {
  return document.getElementById(key);
}

function setStatus(text, kind = "") {
  status.textContent = text;
  status.className = kind;
}

async function load() {
  const settings = await getSettings();
  if (settings.credentialsError) {
    setStatus("The saved username and password could not be decrypted. Enter them again and save.", "err");
  }
  for (const key of Object.keys(DEFAULTS)) {
    const el = field(key);
    if (el.type === "checkbox") el.checked = settings[key];
    else el.value = settings[key];
  }
}

async function save() {
  const settings = {};
  for (const key of Object.keys(DEFAULTS)) {
    const el = field(key);
    if (el.type === "checkbox") settings[key] = el.checked;
    else if (el.type === "number") settings[key] = Number(el.value);
    else if (key === "password") settings[key] = el.value;
    else settings[key] = el.value.trim();
  }
  settings.serverUrl = settings.serverUrl.replace(/\/+$/, "");
  await saveSettings(settings);
}

async function fetchDefaultSavePath() {
  try {
    const result = await browser.runtime.sendMessage({ type: "defaultSavePath" });
    return result.ok ? result.path : "";
  } catch {
    return "";
  }
}

// Save, check the connection, and if no save path was given, fill in
// qBittorrent's own default download folder.
form.addEventListener("submit", async (e) => {
  e.preventDefault();
  await save();
  setStatus("Testing…");

  const result = await browser.runtime.sendMessage({ type: "test" });
  if (!result.ok) {
    setStatus(`Saved, but the connection failed: ${result.message}`, "err");
    return;
  }

  const savePath = field("savePath");
  if (!savePath.value.trim()) {
    const path = await fetchDefaultSavePath();
    if (path) {
      savePath.value = path;
      await save();
    }
  }
  setStatus(`Saved. ${result.message}`, "ok");
});

load();

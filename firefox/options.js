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
    return result && result.ok ? result.path : "";
  } catch {
    return "";
  }
}

// Save, check the connection, and if no save path was given, fill in
// qBittorrent's own default download folder.
async function saveAndTest() {
  if (!/^https?:\/\//i.test(field("serverUrl").value.trim())) {
    setStatus("The address must start with http:// or https://", "err");
    return;
  }
  try {
    await save();
  } catch (e) {
    setStatus(`The settings could not be saved: ${e.message}`, "err");
    return;
  }
  setStatus("Testing…");

  let result;
  try {
    result = await browser.runtime.sendMessage({ type: "test" });
  } catch (e) {
    result = { ok: false, message: e.message };
  }
  if (!result || !result.ok) {
    const reason = (result && result.message) || "the extension gave no answer";
    setStatus(`Saved, but the connection failed: ${reason}`, "err");
    return;
  }

  const savePath = field("savePath");
  if (!savePath.value.trim()) {
    const path = await fetchDefaultSavePath();
    if (path) {
      savePath.value = path;
      await save().catch(() => {});
    }
  }
  setStatus(`Saved. ${result.message}`, "ok");
}

const submitButton = form.querySelector("button[type=submit]");

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (submitButton.disabled) return; // a test is already running
  submitButton.disabled = true;
  try {
    await saveAndTest();
  } finally {
    submitButton.disabled = false;
  }
});

load();

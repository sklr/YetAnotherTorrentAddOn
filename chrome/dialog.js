"use strict";

const SVG_NS = "http://www.w3.org/2000/svg";
const FOLDER_ICON =
  "M1.5 3.5A1.5 1.5 0 0 1 3 2h3.2l1.6 1.8H13a1.5 1.5 0 0 1 1.5 1.5v6.7A1.5 1.5 0 0 1 13 13.5H3A1.5 1.5 0 0 1 1.5 12z";

const id = new URLSearchParams(location.search).get("id");
const input = document.getElementById("savePath");
const recent = document.getElementById("recent");

// savePath null means cancelled. The service worker closes this window once
// the torrent has been handed over.
let finished = false;

function finish(savePath) {
  if (finished) return;
  finished = true;
  for (const button of document.querySelectorAll("footer button")) button.disabled = true;
  if (savePath !== null) document.querySelector("button[type=submit]").textContent = "Sending…";

  const priority = document.querySelector("input[name=priority]:checked").value;
  chrome.runtime
    .sendMessage({ type: "dialogResult", id, savePath, priority })
    .catch(() => {}); // the window closing drops the reply, which is fine
}

function markSelected() {
  for (const button of recent.querySelectorAll("button")) {
    button.classList.toggle("selected", button.dataset.path === input.value.trim());
  }
}

function addRecent(path) {
  const icon = document.createElementNS(SVG_NS, "svg");
  icon.setAttribute("viewBox", "0 0 16 16");
  const shape = document.createElementNS(SVG_NS, "path");
  shape.setAttribute("d", FOLDER_ICON);
  icon.appendChild(shape);

  // Dim everything up to the last separator so the folder name stands out.
  const trimmed = path.replace(/[\/\\]+$/, "");
  const cut = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\")) + 1;
  const parent = document.createElement("span");
  parent.className = "dim";
  parent.textContent = path.slice(0, cut);

  const text = document.createElement("span");
  text.append(parent, path.slice(cut));

  const button = document.createElement("button");
  button.type = "button";
  button.title = `${path}\nClick to select, double-click to send`;
  button.dataset.path = path;
  button.append(icon, text);
  button.addEventListener("click", () => {
    input.value = path;
    markSelected();
    input.focus();
  });
  button.addEventListener("dblclick", () => finish(path));

  const item = document.createElement("li");
  item.appendChild(button);
  recent.appendChild(item);
}

chrome.runtime.sendMessage({ type: "dialogInit", id }).then((info) => {
  if (!info) {
    window.close(); // stale window, e.g. restored after a restart
    return;
  }
  document.title = `Send to ${info.clientName}`;
  document.getElementById("client").textContent = document.title;
  document.getElementById("name").textContent = info.name;
  input.value = info.initial || "";
  input.select();

  if (info.defaultPath) {
    input.placeholder = info.defaultPath;
    document.getElementById("hint").textContent =
      `Leave empty to use ${info.clientName}'s default: ${info.defaultPath}`;
  }

  if (info.recentPaths.length) {
    info.recentPaths.forEach(addRecent);
    document.getElementById("recentBlock").hidden = false;
    markSelected();
  }
  fitWindow();
});

// Resize the window to fit the content: the torrent name can wrap over several
// lines and the recent list varies in length.
async function fitWindow() {
  const form = document.getElementById("form");
  form.style.minHeight = "0";
  const needed = form.offsetHeight;
  form.style.minHeight = "";

  const delta = needed - window.innerHeight;
  if (!delta) return;
  const win = await chrome.windows.getCurrent();
  await chrome.windows.update(win.id, { height: win.height + delta });
}

input.addEventListener("input", markSelected);

document.getElementById("form").addEventListener("submit", (e) => {
  e.preventDefault();
  finish(input.value);
});

document.getElementById("cancel").addEventListener("click", () => finish(null));

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") finish(null);
});

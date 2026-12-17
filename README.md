# YetAnotherTorrentAddOn

A browser extension (Firefox for now; Chrome is planned) that sends magnet links and `.torrent` files from the
browser to a **qBittorrent** or **Transmission** instance through its API.

## Features

- **Left-click to send** – clicking a magnet link or a torrent download sends
  it to the client instead of downloading it. Downloads served by scripts
  (`dl.php?id=…`) are recognised from the server's response, not the URL.
- **Context menu** – right-click any link → *Send to qBittorrent / Transmission*.
- **Works with private trackers** – the `.torrent` file is downloaded by the
  page you clicked on, so it carries your login and passes anti-bot checks,
  then it is uploaded to the client.
- **Client auto-detection** – enter the address; the extension works out
  whether it is qBittorrent or Transmission.
- **Save dialog** (optional) – choose the folder and priority for each torrent,
  with a list of recently used folders.
- **Toolbar button** – opens the client's web UI.
- **Encrypted credentials** – the username and password are stored
  AES-GCM encrypted (see [Security](#security)).

## Install

The extension is not on addons.mozilla.org.

**Temporary (for trying it out)**

1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on…** and pick `firefox/manifest.json`.

It is removed when Firefox restarts.

**Permanent**

Release builds of Firefox only install signed extensions. Sign it as an
unlisted add-on with an addons.mozilla.org API key:

```sh
npx web-ext sign --source-dir firefox --channel=unlisted --api-key=… --api-secret=…
```

Then install the resulting `.xpi` from `web-ext-artifacts/`.

## Setup

1. Open `about:addons` → YetAnotherTorrentAddOn → **Preferences**.
2. Enter the client address, e.g. `http://localhost:8080` (qBittorrent) or
   `http://localhost:9091` (Transmission), and the username and password.
3. Click **Save & test connection**. This detects the client, checks the login
   and, if the save path is empty, fills in the client's default folder.

### Options

| Option | What it does |
| --- | --- |
| Category | qBittorrent category for new torrents. Ignored by Transmission. |
| Tags | Comma-separated tags. Sent as labels to Transmission (4.0+). |
| Save path | Folder on the client's machine. |
| Ask where to save each torrent | Opens the save dialog on every send. |
| Recent folders shown | How many recent folders the dialog lists (0–50). |
| Add torrents paused | Adds without starting. |
| Send … when clicked | Turns left-click interception on or off. |
| Show the "Send to …" entry | Shows or hides the context menu entry. |

### Priority

The save dialog offers Low / Normal / High.

- **Transmission** – sets the torrent's bandwidth priority.
- **qBittorrent** – moves the torrent to the top (High) or bottom (Low) of the
  queue. This needs *Torrent Queueing* enabled in qBittorrent. To find the
  torrent it just added, the extension adds it with a temporary `yatao-…` tag
  and deletes the tag straight after.

## Security

- **Any site can trigger a send.** With left-click sending on, a page's script
  can navigate to a torrent without a real click, and it will be sent to your
  client. Turn the option off and use the context menu if that matters to you.
- **Credentials** are stored encrypted. After removing and re-adding the
  extension, the login must be entered again.
- **Use HTTPS** for a client on another machine; over plain HTTP the login
  travels unencrypted.
- The extension needs access to all sites to catch links and download
  `.torrent` files from any tracker.

## Known limits

- The torrent is downloaded a second time by the extension, so single-use
  download links fail.
- Downloads triggered by a form (POST) are not caught.
- A link that opens in a new tab leaves an empty tab behind.
- The save folder is typed, not browsed.

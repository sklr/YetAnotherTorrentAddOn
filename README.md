# YetAnotherTorrentAddOn

A browser extension for Firefox and Chrome that sends magnet links and
`.torrent` files from the browser to your torrent client through its API.

Supported clients: **qBittorrent**, **Transmission**, **Deluge**,
**rTorrent / ruTorrent**, **Flood**, **aria2**, **µTorrent / BitTorrent** and
**Synology Download Station**.

## Features

- **Left-click to send** – clicking a magnet link or a torrent download sends
  it to the client instead of downloading it. Downloads served by scripts
  (`dl.php?id=…`) are recognised from the server's response, not the URL.
- **Context menu** – right-click any link → *Send to <your client>*.
- **Works with private trackers** – the `.torrent` file is downloaded by the
  page you clicked on, so it carries your login and passes anti-bot checks,
  then it is uploaded to the client.
- **Client auto-detection** – enter the address; the extension works out
  which client is running there.
- **Save dialog** (optional) – choose the folder and priority for each torrent,
  with a list of recently used folders.
- **Toolbar button** – opens the client's web UI. It sits in the extensions
  (puzzle) menu until you pin it to the toolbar.
- **Encrypted credentials** – the username and password are stored encrypted
  (see [Security](#security)).

### Status

Not every browser and client combination has been tried with the real
software, so expect rough edges and please report them.

## Install

The extension is not in the Firefox or Chrome stores. The repository has one
directory per browser: `firefox/` and `chrome/`.

### Firefox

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

### Chrome

1. Open `chrome://extensions` and switch on **Developer mode**.
2. Click **Load unpacked** and pick the `chrome/` directory.

It stays installed across restarts. Other Chromium browsers (Edge, Brave,
Vivaldi) load it the same way.

## Setup

1. Open the extension's options: in Firefox, `about:addons` →
   YetAnotherTorrentAddOn → **Preferences**; in Chrome, `chrome://extensions` →
   **Details** → **Extension options**.
2. Enter the client address and the username and password (see the table
   below).
3. Click **Save & test connection**. This detects the client, checks the login
   and, if the save path is empty, fills in the client's default folder.

| Client | Address to enter | Login |
| --- | --- | --- |
| qBittorrent | Web UI, e.g. `http://localhost:8080` | Web UI username and password |
| Transmission | e.g. `http://localhost:9091` | RPC username and password, if set |
| Deluge | Web UI, e.g. `http://localhost:8112` | Password only |
| rTorrent / ruTorrent | ruTorrent address, or the XML-RPC address (`…/RPC2`) | Web server username and password, if set |
| Flood | e.g. `http://localhost:3000` | Flood username and password |
| aria2 | RPC address, e.g. `http://localhost:6800` | Secret token in the password field |
| µTorrent / BitTorrent | Web UI, e.g. `http://localhost:8080` | Web UI username and password |
| Synology Download Station | DSM address, e.g. `https://nas:5001` | DSM account without two-step verification |

### Options

| Option | What it does |
| --- | --- |
| Category | qBittorrent category for new torrents. Ignored by the other clients. |
| Tags | Comma-separated tags. Sent as labels to Transmission (4.0+) and Flood; rTorrent and Deluge take the first one as the label. |
| Save path | Folder on the client's machine. |
| Ask where to save each torrent | Opens the save dialog on every send. |
| Recent folders shown | How many recent folders the dialog lists (0–50; 0 hides the list). |
| Add torrents paused | Adds without starting. Not supported by µTorrent and Download Station. |
| Send … when clicked | Turns left-click interception on or off. |
| Show the "Send to …" entry | Shows or hides the context menu entry. |

### Priority

The save dialog offers Low / Normal / High. What that means depends on the
client:

| Client | Effect |
| --- | --- |
| Transmission | Bandwidth priority. |
| rTorrent | Torrent priority. |
| qBittorrent | Top (High) or bottom (Low) of the queue. Needs *Torrent Queueing* enabled. The extension finds the new torrent through a temporary `yatao-…` tag, which it deletes straight after. |
| Deluge, aria2 | Top or bottom of the queue. |
| Flood | Torrent priority, on versions that report the added torrent. |
| µTorrent, Download Station | Not supported; the notification says so. |

### Client notes

- **µTorrent** only saves into the folders set in its own preferences (or
  subfolders of them); any other path is ignored with a warning.
- **Download Station** destinations are shared-folder paths such as
  `video/tv`.
- **Deluge** labels need its Label plugin.
- **aria2** has no labels or categories.
- **Download Station** accounts with two-step verification cannot log in.
- **aria2** has no web interface, so the toolbar button just opens its address.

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
- **Chrome:** a torrent download served by a script starts as a normal download
  and is cancelled a moment later, so it can flash in the downloads bar.

## License

[MIT](LICENSE)

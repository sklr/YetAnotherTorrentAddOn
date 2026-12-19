# YetAnotherTorrentAddOn

A browser extension for Firefox and Chrome that sends magnet links and
`.torrent` files to your torrent client through its API.

Supported clients: **qBittorrent**, **Transmission**, **Deluge**,
**rTorrent / ruTorrent**, **Flood**, **aria2**, **µTorrent / BitTorrent** and
**Synology Download Station**.

## Features

- **Left-click to send** – magnet and `.torrent` links go to the client instead
  of being downloaded, including downloads served by scripts (`dl.php?id=…`).
- **Context menu** – right-click any link → *Send to <your client>*.
- **Works with private trackers** – the `.torrent` file is downloaded by the
  page you clicked on, so it carries your login.
- **Client auto-detection** – enter the address; the extension works out which
  client is running there.
- **Save dialog** (optional) – choose the folder and priority for each torrent.
- **Folder history** – the dialog lists the folders you used recently; click
  one to reuse it. How many are shown is set in the options.
- **Toolbar button** – opens the client's web UI.
- **Encrypted credentials** – the login is stored encrypted.

## Setup

Open the extension's options, enter the client address and login, and click
**Save & test connection**.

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

## Client differences

- **Category** is qBittorrent only. **Tags** become labels in Transmission and
  Flood; rTorrent and Deluge (with its Label plugin) take the first one.
- **Priority** is the queue position in qBittorrent (with queueing enabled),
  Deluge and aria2, and the torrent priority in Transmission, rTorrent and
  Flood.
- **µTorrent** and **Download Station** support neither priority nor adding
  paused. µTorrent only saves into folders set in its own preferences;
  Download Station folders are shared-folder paths such as `video/tv`.

## Security and limits

- With left-click sending on, a page's script can trigger a send without a
  real click. Turn the option off and use the context menu if that matters.
- Use HTTPS for a client on another machine.
- The torrent is downloaded a second time by the extension, so single-use
  download links fail. Downloads triggered by a form (POST) are not caught.
- **Chrome:** "Save link as…" on a torrent is also sent to the client unless
  *Send torrent downloads to the client* is switched off.

## Privacy

Nothing is collected. See [PRIVACY.md](PRIVACY.md).

## Problems

Open an [issue](https://github.com/sklr/YetAnotherTorrentAddOn/issues) with
the browser, the torrent client and the text of the error.

## License

[MIT](LICENSE)

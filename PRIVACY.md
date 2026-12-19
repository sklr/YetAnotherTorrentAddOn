# Privacy policy

YetAnotherTorrentAddOn does not collect, transmit or sell any personal data.
It has no analytics, no telemetry and no servers of its own.

## What is stored

Everything is stored locally in your browser's extension storage and never
leaves your device, except as described under "What is sent":

- the torrent client address and the options you set;
- the username and password for the torrent client, stored encrypted;
- the folders you recently saved torrents to.

Nothing is synced to a browser account. Removing the extension deletes all of
it.

## What is sent

The extension makes network requests to two places only:

- **Your torrent client**, at the address you entered: the login, and the
  magnet links or `.torrent` files you choose to send, with the options you
  set (folder, category, tags, priority).
- **The site a torrent comes from**: when you send a `.torrent` link, the
  extension downloads that file from the same site, the way the browser would
  have done.

No data is sent to the developer or to any third party.

## Permissions

- **Access to all sites** – to recognise magnet links and torrent downloads on
  any tracker, and to download the `.torrent` file from the page you are on.
  Page content is not read beyond the link you click, and browsing history is
  not recorded.
- **Storage** – to keep the settings listed above.
- **Notifications** – to tell you whether a torrent was sent.
- **Context menu** – for the *Send to …* entry on links.
- **Web requests / downloads** – to catch torrent downloads and hand them to
  your client instead of saving them to disk, and to make requests to your
  torrent client's API.

## Contact

Questions and reports: open an issue in the project's repository.

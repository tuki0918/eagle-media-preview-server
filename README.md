# Eagle | Media Preview Server

[![Version](https://img.shields.io/badge/last%20release-v0.8.2-blue)](https://github.com/tuki0918/eagle-media-preview-server/releases/tag/v0.8.2)
[![Version](https://img.shields.io/badge/dynamic/json?url=https://community-en.eagle.cool/api/plugin/1f58b8d4-3229-4d77-bbdc-074e688022c9?locale=en&query=$.data.lasteVersion.version&label=store&prefix=v&color=blue)](https://community-en.eagle.cool/plugin/1f58b8d4-3229-4d77-bbdc-074e688022c9)
[![Downloads](https://img.shields.io/badge/dynamic/json?url=https://community-en.eagle.cool/api/plugin/1f58b8d4-3229-4d77-bbdc-074e688022c9?locale=en&query=$.data.downloads&label=downloads&color=blue)](https://community-en.eagle.cool/plugin/1f58b8d4-3229-4d77-bbdc-074e688022c9)

<p align="center">
  <img src="plugin/assets/icon_on.png" width="128" height="128" alt="Media Preview Server icon" />
</p>

<p align="center">
  <a href="https://github.com/tuki0918/eagle-media-preview-server/releases/latest/download/Media.Preview.Server.eagleplugin"><img src="https://img.shields.io/badge/Download-.eagleplugin-2563eb?style=for-the-badge&logo=github" alt="Download .eagleplugin" /></a>
</p>

Media Preview Server is an Eagle plugin that turns the Eagle on your Mac or PC into a self-hosted media server.
Start it with one click, then browse your library (**Media Library**) from phones, tablets, and PCs on your local network.

![Media Preview Server: your Eagle library, on every screen](docs/promo/cover_1.png)

![](docs/screenshot.png)
![](docs/screenshot_detail.png)
![](docs/screenshot_all_tags.png)
![](docs/screenshot_tiles.png)
![](docs/screenshot_list.png)
![](docs/screenshot_slideshow_iphone_frame.png)

## Features

- One-click local preview server for your Eagle library
- Browse the Media Library from phones, tablets, and other computers on the same LAN
- Endpoint URL and QR code for quick access, with a customizable hostname and port
- Installable PWA (**Media Library**) with a cached application shell
- Background audio and video playback with OS media controls
- Picture-in-Picture for video previews on supported browsers
- Search in: limit the search box to an item's name, note, or URL

Optional:

- Auto start: start the server automatically when Eagle launches.
- Password protection: require a username and password to access the viewer.
- Public Network: allow access from other devices on the network.
- HTTPS: use TLS when certificate paths are set.
- Multiple users with Viewer, Editor, Editor + Upload, and Admin roles.
- Library protection: share only the Eagle libraries you select.

Experimental:

- File Upload: add files to the library open in Eagle, for Admin and Editor + Upload users.
- Advanced Sort: sort the viewer by date added, created, or modified, name, type, file size, resolution, rating, or duration.
- Standalone Server: browse one or more Eagle libraries in read-only mode without running Eagle. [Setup and usage](#standalone-server-experimental).

<details>
<summary><strong>PWA Installation</strong></summary>

Install **Media Library** as a progressive web app (PWA) from a supported browser. For access over your LAN, use HTTPS with a certificate your device trusts. On the host, `localhost` also works.

The PWA caches the app interface. Browsing the library still requires a connection to the server.

On iPhone and iPad, open the viewer in Safari, tap **Share → Add to Home Screen**, and keep **Open as Web App** turned on.

<p>
  <img src="docs/pwa_add_to_home_screen.webp" width="240" alt="Add to Home Screen on iPhone" />
  <img src="docs/pwa_icon.png" width="120" alt="Media Library icon on the Home Screen" />
</p>

</details>

<details>
<summary><strong>Search in: choosing which field to search</strong></summary>

The **Search in** button beside the search box chooses what the search text matches: **All fields** (the default, the same search as before), **Name**, **Note**, or **URL**. The button names the choice, on a slightly shaded background, at every screen width, and the browser remembers it. While a search is limited, the results header also says so beside the count (for example **in Note**), even with the search panel closed. **Reset filters** and **Clear filters** return it to All fields.

- **Name:** every word must appear in the name, in any order, ignoring case (`red fox` finds "Fox, red").
- **Note** and **URL:** the text, with spaces at its start and end removed and the spaces inside kept, must appear in the note or the URL, ignoring case (`red fox` doesn't find "fox red").
- In all three, `OR`, `-word`, quotes, and other symbols are plain text. They work as operators only in All fields, and only without other filters or a custom sort (see below).
- The folder, tag, type, and rating filters still apply. A limited search works with one rating at a time: with several ratings selected, the viewer asks you to pick one or to search all fields.
- Results come in the default order (newest first); Advanced Sort is paused while a limited search is shown and comes back with All fields. Items with the same date, or none, may come in a different order through the plugin and the standalone server.
- The type filter matches the extension as Eagle stores it through the plugin (so `png` may miss a file stored as `PNG`), and without regard to case on the standalone server.
- Smart folders ignore the search text, so the search controls, Search in included, aren't available there.

How All fields behaves is unchanged:

- Without filters or a sort, the text goes to the full search, where `OR`, `-word`, and quotes are operators: Eagle's own search through the plugin (name, note, URL, tags, folders, and more), and the standalone server's version of it over the same kinds of text.
- With a folder, tag, type, or rating filter, the whole text is matched against item names only, as one piece.
- With an Advanced Sort, the text is likewise matched against names only.

> [!NOTE]
> Through the Eagle plugin, items in a folder with a password (and in its subfolders) can appear in listings and searches, Search in included, and are counted in totals: this is how Eagle's API answers, and the plugin's other listings already behave this way. The [standalone server](#standalone-server-experimental) leaves those items out everywhere.

</details>

<details>
<summary><strong>Slideshow</strong></summary>

Slideshows start muted on all devices. To hear video or audio, use the speaker button in the bottom playback bar to turn sound on during playback.

![Slideshow on iPhone](docs/screenshot_slideshow_iphone_frame.png)

</details>

<details>
<summary><strong>Video Picture-in-Picture</strong></summary>

Use the **Picture-in-Picture** button in video controls. It appears when the browser supports the loaded video. Closing the preview or switching items closes PiP.

- **Chrome automatic PiP:** Requires HTTPS, audible playback, and permission for the site. “Can ask” also depends on playback history. [Requirements](https://developer.chrome.com/blog/automatic-picture-in-picture-media-playback).
- **macOS Safari:** Enable **Video Viewer** from Safari's Page Menu for automatic PiP when switching tabs. [Details](https://webkit.org/blog/15865/webkit-features-in-safari-18-0/#viewer).
- **Mobile:** Support varies by browser and OS. If an installed web app lacks PiP, try opening the URL in Safari.

</details>

<details>
<summary><strong>File Upload (experimental)</strong></summary>

> [!NOTE]
> This feature is experimental and may change. For regular imports, adding files directly in Eagle is recommended.

Admin and Editor + Upload users can upload with the upload button at the top right of the viewer.

![Upload dialog](docs/screenshot_upload.png)

![Use case: upload](docs/use_case_upload.png)

Uploads add files to the library open in Eagle, up to 2 GB each by default, with an optional folder and tags. A copy stays in this computer's temp folder for about 15 minutes, then the running server removes it. If the server stops first, the copy is removed after it starts again.

The panel has no setting for the upload limits. To change them, stop the server and edit `~/.eagle-media-preview-server/settings.json`: `uploadMaxSizeMB` is the size limit per file (default `2048`), and `uploadTimeoutMinutes` is the time allowed to receive one file (default `60`). Raise the timeout along with a larger size limit.

The viewer can show **Success** before a file is really in the library. If Eagle already has the same file, it opens its **Duplicate File Alert** on this computer, and the file isn't added until someone chooses **Use existing file** or **Keep both** there.

</details>

<details>
<summary><strong>Settings</strong></summary>

#### Server Status

Start or stop the server, copy the endpoint URL, or scan the QR code to open the viewer on your phone. The quick toggles below the URL control **Auto start**, **Password protection**, **Public Network**, and **HTTPS**.

![](docs/server_panel.png)

Settings are locked while the server is running. Stop the server to edit them.

#### General

Hostname and port.

![](docs/server_panel_general.png)

Set **Hostname** to a hostname such as `studio-mac.local`, `windows-pc.local`, or `media-server.lan` (without `http://`, a port, or a path). Stop the server, enter the hostname under **Settings → General**, and save. The endpoint URL, copy/open actions, and QR code use this hostname with the configured HTTP/HTTPS protocol and port. Clear the field to return to the automatic localhost/LAN IP URL.

The saved hostname is explicitly allowed for sign-in and writes; the request Origin must still match the protocol, host, and port. Other custom hostnames remain blocked. This setting does not register DNS or advertise mDNS: configure name resolution separately and enable **Public Network** to connect from other devices. For HTTPS, the certificate must cover the custom hostname and be trusted by each client.

#### Access

Users and sign-in session settings.

![](docs/server_panel_access.png)

Use this tab to choose which users can sign in to the viewer. To let other devices on the LAN open the viewer, turn on **Public Network** in Server Status. User roles define the available actions:

- Viewer: browse and preview media
- Editor: edit rating, tags, categories, notes (annotation), and source URL from the preview panel
- Editor + Upload: everything an Editor can do, plus uploading files
- Admin: everything an Editor can do, including uploads, plus opening every shared library, including libraries limited to selected users

Authentication is optional. When password protection is enabled, browser access uses the built-in login screen and cookie-based sessions. Sessions expire after the configured session duration, 7 days by default.

> [!IMPORTANT]
> Media is stored in the browser's normal cache and may be reused for up to one hour after it is fetched, without asking the server. Signing out, switching accounts, or switching libraries does not immediately remove media that is already cached, even if the account can't open that library. On a shared device, use a private window.

#### Libraries

Choose which Eagle libraries the viewer may serve, and turn on Advanced Sort.

![](docs/server_panel_libraries.png)

Eagle can only have one library open, and the viewer serves whichever library that is. Turn on **Share only selected libraries**, check the libraries to share, and save. If you open a different library in Eagle, viewers see the "Media Library is offline" page as soon as the viewer opens, before signing in, until a shared library is open again. The list shows the library open in Eagle and Eagle's recent libraries; use the reload icon at the top of the list to refresh it. Checked libraries are saved by path.

The list's status shows **Online** for the shared library viewers can open right now: the server is running and it is the library open in Eagle. Other saved shared libraries show **Offline**, and libraries that aren't shared, or whose sharing isn't saved yet, show nothing.

**Who can open a library.** With **Password protection** on, each shared library can be limited to selected users. The people button at the end of the library's row shows **All** (the default: everyone with an account) or how many users can open it, counting admins; click it, choose **Selected users**, and tick the users who may open the library. Admins can always open every shared library. A user who signs in while a library they may not open is open sees a message saying so, stays signed in, and can connect again once a library they may open is open, or sign in as another user. The check applies to every request, not only at sign-in, so an existing session loses access as soon as Eagle switches to a library that user may not open.

If every selected user is deleted, the library stays limited and only admins can open it (nobody, if there are no admins); it never opens to everyone. Renaming a user in **Access** keeps their libraries. With password protection off, the selections are kept but not applied.

Like other settings, these are locked while the server is running and take effect when the server starts.

**Switching libraries.** Click the folder icon on a library's row and confirm to open that library in Eagle. This also works while the server is running; connected viewers return to the connect screen. Only this panel can switch libraries: viewers can never switch the library open in Eagle.

**Advanced Sort (experimental).** Off by default; the feature may change. Stop the server, check **Full scan**, save, and start the server again. The viewer's search panel then has a Sort menu next to the type and rating filters: date added, created, or modified, name, type, file size, resolution, rating, or duration. The buttons beside it switch the direction. Each sort starts newest, highest, largest, or longest first, and names and types start A to Z. **Reset filters** and the library name in the side menu return to the default order. Smart folders always keep the default order.

Eagle's API doesn't support sorting items, so when the server starts it scans every item of the library open in Eagle into memory, in the background. It asks Eagle for the items 1,000 at a time, twice a second, so Eagle stays responsive: about 2.5 minutes for 300,000 items. Item files are opened only for items Eagle leaves out (those in the trash), so the scan hardly touches the disk or a NAS (on Windows, it doesn't keep Microsoft Defender busy either). Meanwhile the viewer can be used as usual; only the Sort menu is disabled ("Preparing sort…") until the scan is done, and the plugin panel shows its progress under Server Status. To avoid the scan, leave Advanced Sort off. Sorts are then quick, and changes made in Eagle show up within a few seconds. The memory is kept while the server runs, and given back when Eagle opens another library (which is then scanned) or when the server stops. The library itself is never changed. While a sort is on, search text matches item names only. A **Search in** choice other than All fields pauses the sort and shows the default order.

#### Security

HTTPS/TLS settings.

![](docs/server_panel_security.png)

HTTPS protects the login password and session cookie on the network. For local/LAN use, `mkcert` is the recommended way to create a trusted development certificate.

See [HTTPS and mkcert CA Operations](docs/https-mkcert.md) for setup, plugin HTTPS settings, Windows/macOS/iOS/Android CA trust steps, and private-key cautions.

- `TLS Cert`: the certificate file
- `TLS Key`: the matching private key file

#### Activity

See which devices connected and what they did: sign-ins, views, edits, failed requests, and server events. Successful browsing isn't listed. Recent events can be filtered by type and searched by any text they show. Click an address, user, or event to filter by exactly that value.

![](docs/server_panel_activity.png)

Block a device from its row or by entering an address or CIDR range under **Blocked addresses**. Blocks apply right away, also while the server is running.

![](docs/server_panel_activity_blocked.png)

Each management panel shows up to 7 days of its own access history and can export it as CSV. By default, the Eagle plugin writes to `~/.eagle-media-preview-server/access-log.jsonl` and the standalone server writes to `~/.eagle-media-preview-server/standalone-access-log.jsonl`.

</details>

## Use Cases

To open the viewer on another device, use the URL or scan the QR code shown in **Server Status**.

#### Personal: browse your own library from your laptop and phone

With **HTTPS** set up, you can install the viewer as a **PWA** and open it like an app.

![Use case: personal](docs/use_case_personal.png)

#### Family: a home media library on a NAS

Give each person their own account and choose **Share only selected libraries** to share just the family library.

![Use case: family](docs/use_case_family.png)

#### Business: a quick share with a teammate

Share the project library over **HTTP** on the office LAN and give your teammate a **Viewer** account to preview the files. Stop the server after the review.

![Use case: business](docs/use_case_business.png)

Diagram sources are in [docs/use-cases](docs/use-cases).

## Architecture

![Media Preview Server overview](docs/architecture_overview.png)

The preview server, plugin window, and settings file come from this plugin, not from Eagle itself; the plugin runs the server inside Eagle. Browsers on other devices talk only to that preview server. They never get direct access to Eagle's own API or the library folder.

For the detailed architecture, access control, and file protection, see [Runtime Model in EAGLE_PLUGIN_SPEC.md](docs/EAGLE_PLUGIN_SPEC.md#runtime-model).

## Standalone Server (experimental)

The standalone server lets the viewer browse Eagle libraries **without Eagle running**. It reads the library folders directly, and can serve several libraries at once; the viewer then shows a library picker.

![Standalone server overview](docs/architecture_standalone.png)

<details>
<summary><strong>Overview and usage</strong></summary>

- **Read only.** Starring, editing, and uploading need the plugin in Eagle.
- **Same users and address as the plugin.** It uses the plugin's `settings.json` for users, sign-in, HTTPS, port, and hostname. Use the optional management panel to edit those settings. A server whose port is in use, by the running plugin for example, is skipped.
- **Limits.** Smart folders aren't shown, each start reads the whole library (about 16 s per 300,000 items), and it runs with Node.js from this repository; there's no app or installer yet.

```sh
npm run build
npm run standalone -- -f
```

Without `--library`, it runs the servers listed in `~/.eagle-media-preview-server/standalone.json`, or, without that file, serves the libraries the plugin shares. `-f` also prints each access log entry in the terminal as it happens; leave it out to run quietly.

Run `--panel` to start the local management panel, then open the printed URL in a browser on that machine. Its default port is `41531`. Use `--panel-port` to change it. It uses the default `settings.json` and displays the access log under **Activity**. Start and stop the viewer server from the panel and add libraries under **Settings → Libraries**. With **Auto start** on, the viewer server starts with the CLI; with it off, start it from the panel. Auto start is the same setting as the plugin's.

```sh
npm run standalone -- --panel
# Or use a different management port
npm run standalone -- --panel --panel-port 41080
```

To serve specific libraries instead:

```sh
npm run standalone -- --library ~/Pictures/Photos.library --library /Volumes/nas/Work.library
```

> [!NOTE]
> **Windows PowerShell** may drop the `--`, so npm never passes the options on. Do one of these instead:
>
> - Quote it: `npm run standalone '--' -f`
> - Run the same command in Command Prompt (cmd).
> - Skip npm: `node bin/eagle-media-server.cjs -f`

For options, `standalone.json`, and the access log, see [Standalone server in DEVELOPMENT.md](docs/DEVELOPMENT.md#standalone-server-experimental). For how it works, see [the design doc](docs/design/standalone-server.md).

</details>

## Details

See [EAGLE_PLUGIN_SPEC.md](docs/EAGLE_PLUGIN_SPEC.md) for plugin behavior, settings, server routes, authentication, and runtime details.

See [DEVELOPMENT.md](docs/DEVELOPMENT.md) for requirements, development, build, and verification.

See [store_description.md](docs/promo/store_description.md) for the Eagle plugin store listing text.

## Future Plans

<details>
<summary>Planned features and limitations</summary>

- Expand support for additional file extensions
- Add AI-related capabilities

#### Limitations

The displayed content depends on the Eagle library opened by the Eagle app running on the server side. The [standalone server](#standalone-server-experimental) instead serves the libraries it is given, read only.

These are planned, but on hold until the Eagle API supports them:

- Sort smart folders, and sort without first reading the library into memory as Advanced Sort does
- Add or remove favorite tags
- Filter by multiple file extensions at once
- Use search filters inside smart folders

</details>

## Disclaimer

This plugin is intended for use on a local or trusted LAN, not for public internet access.

The author is not responsible for unintended access, data exposure, or any damage caused by misconfiguration, insecure network settings, weak passwords, disabled authentication, or public exposure of the server.

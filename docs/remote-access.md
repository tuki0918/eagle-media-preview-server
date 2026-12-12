# Opening your library on your other devices

This guide covers the two ways to reach the viewer from another device:

- **Tailscale**: encrypted access from your own devices, at home or away. Tailscale is a separate app that connects your devices in a private network (a "tailnet"). Tailscale Serve, one of its features, gives this computer an `https://` address that only your tailnet can open and passes those requests to the viewer.
- **Public Network**: other devices on the same network, without Tailscale. This is plain HTTP and is not encrypted.

The two are exclusive: turn on one or the other.

Claims about Tailscale below link to Tailscale's own pages. They were read on 2026-12-10.

## 1. Before you start

1. **Check this computer's name.** Tailscale's HTTPS addresses use the device name, such as `https://studio-mac.tail1234.ts.net`. The certificate for that name is published in public certificate logs, so anyone can see the name. If the name includes something private, such as your full name, rename the computer in Tailscale first.
2. **Install Tailscale** on this computer and on each phone or tablet you want to use, and sign in to the same Tailscale account on all of them.
3. **Turn on MagicDNS and HTTPS Certificates** on the DNS page of the [Tailscale admin console](https://login.tailscale.com/admin/dns). Without them, Tailscale can't give this computer an `https://` address.
4. **Make the `tailscale` command available:**
   - macOS, Tailscale app from Tailscale's website: turn on **CLI integration** in the app's settings.
   - macOS, App Store app: it has no `tailscale` command. Use the app's own executable in its place, for example `"/Applications/Tailscale.app/Contents/MacOS/Tailscale" serve --https=443 41532`.
   - Windows: the installer adds `tailscale` to the command prompt. Tailscale's own Serve examples run it in an Administrator terminal: right-click **Start** and choose **Terminal (Admin)**. If the command reports that it isn't allowed, run it again there.

   See [Tailscale's command-line reference](https://tailscale.com/docs/reference/tailscale-cli?tab=macos) and its [Serve examples](https://tailscale.com/docs/reference/examples/serve).
5. **Add a user** with a password in **Settings → Access**, and turn on **Password protection**. The plugin asks for a user name and password for every Tailscale connection, and the server doesn't start with a Tailscale address without both.

The plugin doesn't install, run, read or change Tailscale. You run one Tailscale command yourself, and the plugin only shows it.

## 2. Tailscale's plan and rules, in plain words

From Tailscale's [pricing](https://tailscale.com/pricing), [free plans](https://tailscale.com/docs/account/manage-plans/free-plans-discounts), [Terms of Service](https://tailscale.com/terms) (updated 2026-08-25) and [Acceptable Use Policy](https://tailscale.com/tailscale-aup) (updated 2025-06-30):

- Tailscale's free Personal plan is for personal, non-commercial use. It allows up to 6 users and any number of your own devices. Tailscale lists no data limit.
- Using this for work? Tailscale's free plan isn't meant for business use. Use **Public Network** on your office network, as in the business example in the README, or a paid Tailscale plan.
- Tailscale can suspend or close an account, with or without notice, for what its Acceptable Use Policy forbids. That includes illegal content, sharing material that infringes other people's rights, malware, phishing, and putting an undue load on Tailscale's service. Tailscale describes no appeal process.
- Tailscale says it doesn't monitor, and can't monitor, what you send. Your photos and videos are encrypted between your own devices.
- Viewing your own library on your own devices is what this feature is for.
- Don't use `tailscale funnel`: it makes the library public. Requests through it still need a user name and password.

Read the linked pages for the full terms. They can change.

## 3. Set up

The steps are the same on macOS and Windows. Where this guide says Terminal, on Windows use an Administrator terminal (**Terminal (Admin)**), as Tailscale's Serve examples do.

1. Open **Settings → Tailscale** and turn on **Tailscale**. The server then listens only on this computer.
2. The tab shows the command with the server's own port, for example with the default port 41532:

   ```bash
   tailscale serve --https=443 41532
   ```

   It forwards `https://` on port 443 to `http://127.0.0.1:41532` on this computer.

   Copy it with the copy icon and run it in Terminal. **Keep the Terminal window open while your devices connect.** Control-C stops access. The command doesn't need the server running.
3. Paste the `https://….ts.net` address the command printed in the **Tailscale URL** field, and click **Save settings**. Like the other settings, the address is saved while the server is stopped.
4. Start the server. Open the address on a device with Tailscale turned on, or scan the QR code, and sign in.

Each time you want your devices to connect, start the server and run the command again. **Auto start** brings the server back when Eagle starts, but not the command. To have it always on, run the command under your own service manager, as in [Servers without a screen](#servers-without-a-screen).

To stop forwarding, press Control-C in that Terminal window. Closing the window, logging out or restarting also stops it.

### The Tailscale URL

The address is checked only for its form: `https://`, a host name (not an IP address), no path, and a port from 1 to 65535 if it has one. An address in another form is refused when you click **Save settings**, with the reason, and nothing is saved. The plugin doesn't try to reach it. With an address ending in a port, such as `https://studio-mac.tail1234.ts.net:8443`, the command uses that port: `--https=8443`.

The address is fixed while the server runs: stop the server to change it. If you turn **Tailscale** on or off while the server runs, the server restarts with the new setting. If another app or the command line changes it, **Server Status** and **Settings → Tailscale** say "The server is running with an earlier Tailscale setting. Restart the server to apply the saved one."

A saved address that isn't a Tailscale name, such as one for your own reverse proxy, works the same way.

### Turning Tailscale off

Turning **Tailscale** off keeps the saved address, but the server no longer uses it: it serves this computer only, or your network with **Public Network** on. Devices signed in through the address sign in again next time. The plugin and the standalone panel then remind you to press Control-C in the Terminal window running `tailscale serve`, also when you turn it off before saving an address.

Turning **Tailscale** on again uses the saved address, without pasting it again. The field shows it, so you can change it if this computer's name in Tailscale changed.

### The standalone server

In the standalone server's management panel, the same switch and field are in **Settings → General**. The **Tailscale** switch saves at once, like **Public Network**, also while the server runs. The address is saved with the other settings while the server is stopped, as in the plugin:

1. Turn on **Tailscale**, run the command and keep its window open. With **Public Network** on, the panel first asks to turn it off; the switch then saves Tailscale on and this computer only together.
2. Paste the `https://` address it printed in **Tailscale URL**, and save.
3. Start the server.

The standalone CLI prints the command for each server that has an address.

### Servers without a screen

For the standalone server on a machine without a desktop, run the same command under the same service manager that runs the server.

To stop, stop the forwarding first, check with `tailscale serve status --json` that the port is gone (see below), and only then stop the server. Then no other program can take the server's port while Tailscale still forwards to it.

### While the command runs

Forwarding stays on while the command's window is open, even when you stop the server or quit Eagle. While the server is stopped, if another app uses the same port, devices allowed to reach this computer in your tailnet can reach that app. Those are your own devices, other members of your tailnet that your access rules allow, and people you shared this computer with. Press Control-C when you won't use it for a while, and before you let another app use that port.

### How to check that the command has stopped

Run `tailscale serve status --json`. The HTTPS port must appear neither at the top level nor under `Foreground`.

### Limits

- One `https://` address per server. Within one configuration (the plugin's settings and the standalone server's `standalone.json`), two servers can't use the same Tailscale name with different ports, because sign-ins don't tell ports apart: use the ports of one server, or separate configurations.
- The plugin can't tell whether the command is running. When devices can't connect, check the window first.

## 4. Direct or relayed

On the same Wi-Fi, Tailscale normally connects directly. On mobile data, or on office or hotel Wi-Fi, it may go through Tailscale's relay servers. They are slower and limit speed to share capacity fairly.

- To see which one you have, run `tailscale status` on the Mac (it shows `direct` or `relay` for each device), or `tailscale ping <device>`. See [connection types](https://tailscale.com/docs/reference/connection-types).
- If it's relayed, try another network. IPv6 on both sides helps.
- [Peer Relays](https://tailscale.com/docs/features/peer-relay) are an advanced option for networks that are always relayed.

## 5. Large files

- If an upload is interrupted before the file was sent, try again, on Wi-Fi if you can.
- If it stops while "Adding" or shows "unknown", check Eagle first: the file may already be there.
- An upload stops if the connection pauses for about a minute. The size limit (2048 MB) and the time limit (60 minutes) are defaults you can change in the settings (`uploadMaxSizeMB` and `uploadTimeoutMinutes`, see the [plugin spec](EAGLE_PLUGIN_SPEC.md)).

## 6. When it doesn't connect

- Tailscale is turned on on the phone or tablet.
- iPhone and Android run only one VPN at a time, so turn off other VPN apps. See [Tailscale and other VPNs](https://tailscale.com/docs/reference/faq/other-vpns).
- On iPhone, leave Tailscale's [VPN On Demand](https://tailscale.com/docs/features/client/ios-vpn-on-demand) on its default. A custom "Wi-Fi only" rule turns it off on mobile data.
- If pages load but videos stall on one network only, try another network.
- If the command prints "Tailscale is stopped.", turn Tailscale on in the Tailscale app (or run `tailscale up`), then run the command again. On macOS the Tailscale app must be running for the command to work.
- The Terminal window running `tailscale serve` is still open. Click the Endpoint in **Server Status** to open the address in this computer's browser; it goes through Tailscale like any device.
- If `tailscale serve` says the port is already in use, let `P` be the HTTPS port of your address (443 when the address has no port, 8443 for `https://…ts.net:8443`). Run `tailscale serve status --json`. If port `P` has only one mount, at `/`, to `http://127.0.0.1:<port>`, where `<port>` is the server's port, it is a forwarding left on from an earlier setup. Remove it, in the same account, with:

  ```bash
  tailscale serve --bg --https=P --set-path=/ off
  ```

  For example, `tailscale serve --bg --https=8443 --set-path=/ off` for an address ending in `:8443`. Then run the command again. If port `P` has other mounts, they belong to something else. Leave them alone.

## 7. Moving from built-in HTTPS

Built-in HTTPS (your own certificate files, for example made with mkcert) was removed. A server whose settings still turn it on doesn't start: nothing listens on its port, and the certificate and key files are not read. The settings keep `httpsEnabled`, `httpsCertPath` and `httpsKeyPath` as they are until you choose one of the ways below, and the files themselves are never changed or deleted.

**In the plugin and the standalone panel**, Server Status shows "This server used built-in HTTPS, which was removed. It won't start until you choose how devices connect." with **Set up Tailscale**, **Use without encryption…** and **Close**:

- **Set up Tailscale** turns built-in HTTPS off only after you confirm the Tailscale address saved in the settings. It asks "Use the saved Tailscale address?"; **Use this address** turns built-in HTTPS off and saves that address. The server stays stopped, and the panel says "Built-in HTTPS is off. Start the server to connect."; start it as usual. If the address can't be used (for example it isn't a valid `https://<name>.ts.net` address, or there is no user with a password), nothing changes and the panel says why.
  - Without a saved address, it opens the settings where you save one first: **Settings → Tailscale** in the plugin, which it turns on, **Settings → General** in the standalone panel. Enter the address and save it, then choose **Set up Tailscale** again.
  - To use another address, save it there first, then choose **Set up Tailscale** again. In the plugin, **Change address** in the question opens **Settings → Tailscale**.
  - Confirming saves the address shown in the question and turns **Tailscale** on.
  - Saving settings, starting the server and the **Tailscale** switch never turn built-in HTTPS off.
- **Use without encryption…** asks first, then turns built-in HTTPS off; the server stays stopped until you start it. Devices on the same network connect over plain HTTP. **Tailscale** is turned off and a saved address is cleared; where the server listens stays as it was.
- **Close** hides the notice; the server still doesn't start. When you start it later, Server Status says why it didn't start and offers **Show options**, which brings these choices back.

**In the standalone CLI**, a server that still uses built-in HTTPS is skipped with a message that says what to change and where; the other servers start. When every server is skipped, the CLI exits with code 78. Where the address and host go depends on how the server is defined. Password protection is set in the settings file the CLI reads: the plugin's own by default, so turn it on in the plugin; with `--settings <file>`, turn it on in that file, for example in the standalone panel opened with `--panel --settings <file>`. The CLI prints that file's path on a line of its own, as it is; quote it as your shell needs.

- **A server in `standalone.json`**: change that server's entry. For Tailscale, set `"httpsEnabled": false` and `"host": "127.0.0.1"`, add `"externalUrl": "https://<name>.ts.net"`, and turn on password protection. For unencrypted access on this network, set `"httpsEnabled": false` and remove `"externalUrl"`. An entry's own `"httpsEnabled": false` overrides a `true` in `settings.json` for that server only, so you can move one server at a time; the others stay held.
- **`--library` on the command line**: set `"httpsEnabled": false` in the settings file. For Tailscale, also turn on password protection and add `--host 127.0.0.1 --external-url https://<name>.ts.net` to the command. For unencrypted access, leave out `--external-url`.
- **The plugin's shared libraries** (no `standalone.json` and no `--library`): set `"httpsEnabled": false` in the settings file. This way of serving takes no Tailscale address, even one saved in the plugin; for Tailscale, run with `--library` as above, or list the server in `standalone.json`.

For example, for a server in `standalone.json`:

```
Server 2 (port 41533, from ~/.eagle-media-preview-server/standalone.json) was not started:
it uses the removed built-in HTTPS.
  For Tailscale: in server 2 of ~/.eagle-media-preview-server/standalone.json, set "httpsEnabled": false and "host": "127.0.0.1",
    add "externalUrl": "https://<name>.ts.net", and turn on password protection in the plugin.
  For unencrypted access on this network: in server 2 of ~/.eagle-media-preview-server/standalone.json, set "httpsEnabled": false and remove "externalUrl".
```

A value of `httpsEnabled` that is neither `true` nor `false` (such as the string `"false"`) is treated the same way.

After you move:

- the server has a new address and QR code;
- bookmarks and home-screen apps saved from the old `https://<ip>:<port>` address belong to the old address, so add them again;
- viewer preferences start fresh;
- everyone signs in again.

## 8. A lost device, and restoring settings from a backup

To sign out a device you lost, change the password of each user who signed in on it, in **Settings → Access**. A new password signs out every device of that user; the other users stay signed in.

Sign-ins are also tied to `~/.eagle-media-preview-server/settings.json.epoch`, beside the settings file. Restoring an old copy of that file brings back the sign-ins that were valid when it was copied. After restoring settings from a backup, change each user's password, so every device signs in again.

The panel's own server applies a new password at once. Another server still running with the same settings, such as the standalone server, keeps the old sign-ins until it restarts. After you change the passwords, also after a restore, restart every other server that uses these settings.

## 9. Device addresses

With a Tailscale address (a `*.ts.net` name), Activity shows each device's own Tailscale address. The server takes it from the one `X-Forwarded-For` line that Tailscale Serve sends, and only for requests that come in at that address. So each device has its own row, can be blocked on its own, and has its own sign-in lockout per user name. There is no setting for it.

With a saved address that isn't a Tailscale name, such as one for your own reverse proxy, every device appears as this computer (`127.0.0.1`) by default. They share one row, can't be blocked one by one, and share the sign-in lockout per user name. The panel has no switch for this; `trustForwardedFor` in the settings file turns it on (see the [plugin spec](EAGLE_PLUGIN_SPEC.md)). It works only with a front end that replaces the `X-Forwarded-For` header with the one address it saw, as Tailscale Serve does. A front end that adds its address to the header the device sent is not supported: everyone coming through it appears as this computer.

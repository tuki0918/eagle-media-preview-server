# Opening your library on your other devices

This guide covers the two ways to reach the viewer from another device:

- **Tailscale**: encrypted access from your own devices, at home or away. Tailscale is a separate app that connects your devices in a private network (a "tailnet"). Tailscale Serve, one of its features, gives this Mac an `https://` address that only your tailnet can open and passes those requests to the viewer.
- **Public Network**: other devices on the same network, without Tailscale. This is plain HTTP and is not encrypted.

The two are exclusive: turn on one or the other.

Claims about Tailscale below link to Tailscale's own pages. They were read on 2026-12-10.

## 1. Before you start

1. **Check this Mac's name.** Tailscale's HTTPS addresses use the device name, such as `https://studio-mac.tail1234.ts.net`. The certificate for that name is published in public certificate logs, so anyone can see the name. If the Mac's name includes something private, such as your full name, rename the Mac in Tailscale first.
2. **Install Tailscale** on this Mac and on each phone or tablet you want to use, and sign in to the same Tailscale account on all of them.
3. **Turn on MagicDNS and HTTPS Certificates** on the DNS page of the [Tailscale admin console](https://login.tailscale.com/admin/dns). Without them, Tailscale can't give this Mac an `https://` address.
4. **Add a user** with a password in **Settings → Access**, and turn on **Password protection**. The plugin asks for a user name and password for every Tailscale connection, and the server doesn't start in Tailscale mode without both.

## 2. Tailscale's plan and rules, in plain words

From Tailscale's [pricing](https://tailscale.com/pricing), [free plans](https://tailscale.com/docs/account/manage-plans/free-plans-discounts), [Terms of Service](https://tailscale.com/terms) (updated 2026-08-25) and [Acceptable Use Policy](https://tailscale.com/tailscale-aup) (updated 2025-06-30):

- Tailscale's free Personal plan is for personal, non-commercial use. It allows up to 6 users and any number of your own devices. Tailscale lists no data limit.
- Using this for work? Tailscale's free plan isn't meant for business use. Use **Public Network** on your office network, as in the business example in the README, or a paid Tailscale plan.
- Tailscale can suspend or close an account, with or without notice, for what its Acceptable Use Policy forbids. That includes illegal content, sharing material that infringes other people's rights, malware, phishing, and putting an undue load on Tailscale's service. Tailscale describes no appeal process.
- Tailscale says it doesn't monitor, and can't monitor, what you send. Your photos and videos are encrypted between your own devices.
- Viewing your own library on your own devices is what this feature is for.
- Don't use `tailscale funnel`: it makes the library public. The plugin won't change a port that has Funnel settings, but it can't stop Funnel set up by hand; requests through it still need a user name and password.

Read the linked pages for the full terms. They can change.

## 3. Set up

1. Open **Settings → Tailscale**. The line under the switch shows whether Tailscale is installed and connected. If it says "Tailscale is installed but not connected.", open the Tailscale app and connect; the line updates within about 10 seconds.
2. Turn on **Tailscale**. Where the plugin can read Tailscale, the switch also makes Tailscale forward this Mac's address to the server (see "With the switch" below); elsewhere the tab shows a command for that (see "With the command"). The server starts and listens only on this Mac.
3. Open the address on a device with Tailscale turned on, or scan the QR code, and sign in.

### The address

When the plugin can read Tailscale (on macOS with the Tailscale app from Tailscale's website), there is no address to type. Turning on **Tailscale** in **Settings → Tailscale** reads this Mac's name and saves it; if the name can't be used then, nothing is saved and the tab says why. Each time the server starts, the plugin reads the name again and uses `https://<name>`, such as `https://studio-mac.tail1234.ts.net`, on port 443. The Endpoint and the QR code show it while the server runs.

If the name can't be used when the server starts, the server starts without the Tailscale address: this Mac and, with **Public Network** on, other devices on your network still work. **Server Status** and **Settings → Tailscale** say why, with what to do:

- Tailscale isn't connected or isn't signed in: open Tailscale and connect, then restart the server.
- HTTPS Certificates are off: turn them on in the admin console, then restart the server.
- The plugin couldn't read Tailscale: open Tailscale and check that it's running, then restart the server.

Until that restart, the server runs without the Tailscale address: the Endpoint and the QR code are this Mac's or your network's, and the plugin doesn't create a forwarding or check the connection. Turning **Tailscale** off still removes the forwarding.

The address is fixed while the server runs. If another app or the command line saves a different address while the server is starting, the start uses that address and doesn't change it. If one changes, sets or clears the address while the server runs, **Server Status** and **Settings → Tailscale** say "The server is running with an earlier Tailscale setting. Restart the server to apply the saved one."

If Tailscale reports a name that isn't a valid host name, the plugin treats it like a name it couldn't read: the saved address stays as it is, and the server starts without it. If this Mac's name in Tailscale changes, the next start uses the new name, and every device signs in again, as after any address change.

With the App Store version of Tailscale, on Windows, with a Tailscale version the plugin hasn't been checked with, from a macOS account that isn't an administrator, or with more than one Tailscale account on this Mac, the plugin can't read the name, and **Settings → Tailscale** has an **HTTPS address** field instead (see "With the command" below). A saved address that isn't a Tailscale name, such as one for your own reverse proxy, also keeps its field.

### With the switch

On macOS, with the Tailscale app downloaded from Tailscale's website, the **Tailscale** switch in **Settings → Tailscale** also turns the forwarding on and off. You don't need to stop the server to use it.

- **Turning it on** asks first: "Turn on Tailscale?". After **Turn on**, the plugin checks Tailscale's current settings, saves this Mac's address, and adds one forwarding from this Mac's `https://` address to the server. The switch turns on only once that forwarding is there. With **Cancel**, or if the forwarding can't be added, the switch stays off, and one line under it says why. If the forwarding to this server is already on, there is nothing to ask, and the switch just turns on. If something else already uses the port in Tailscale, such as Funnel or a forwarding to another port, the switch stays off, and the line below it says what.
- **Turning it off** asks first: "Turn off Tailscale?". After **Turn off**, the plugin removes the forwarding, then turns Tailscale off. If the removal fails or can't be confirmed, the switch stays on, and one line under it says why.

Right after the switch turns on, and each time the server starts, the plugin checks that this Mac reaches the server at its address. Nothing shows when it works. If it doesn't, one line under the switch says what went wrong.

Tailscale's settings change only when you click the switch, or a link on one of the lines below. Starting or stopping the server, saving settings and reading this Mac's name don't change them.

**Settings → Tailscale** shows one line, sometimes with a small link, for each state that needs your attention:

- The switch is on, but the forwarding was removed elsewhere: **Turn on** adds it again, after the same question.
- A forwarding to this server is still on while the switch is off: **Turn off** removes it. When the plugin can't remove it, the line has no **Turn off**; use the command in [How to turn forwarding off](#how-to-turn-forwarding-off).
- The forwarding stays on while the server is stopped: turn **Tailscale** off to remove it. This is normal, and only this tab says it.
- Another app listens on the forwarded port: **Turn off** removes the forwarding.
- Tailscale forwards this Mac's address to another port: **Change…** turns that forwarding off, or moves it to this server's port.
- This Mac's address is also forwarded at another port: **Turn off** removes that one.
- Funnel, Services, Serve settings the plugin can't read, or other settings on the port: the plugin doesn't change them. Change them with the `tailscale` command.

**Server Status** shows nothing about Tailscale while everything works. Stopping the server with **Tailscale** on is normal, so the forwarding that stays on isn't shown there. It shows one line when you need to act: another app on the forwarded port, Funnel, Services or Serve settings the plugin can't read, other forwarding the plugin can't confirm is off while the server is stopped, a forwarding left on while Tailscale is off or left at another address, or Tailscale's name not usable. The links for it are in **Settings → Tailscale**.

If HTTPS Certificates are off, **Settings → Tailscale** says so with a link to the admin console, and the switch doesn't turn on until they are on.

The switch doesn't change forwarding with the App Store version of Tailscale, on Windows, with a Tailscale version the plugin hasn't been checked with, from a macOS account that isn't an administrator, or with more than one Tailscale account. **Settings → Tailscale** then says why, and shows the command instead. When the plugin can't read Tailscale for another reason, for example Tailscale isn't running, the tab says what to do, and the command isn't needed.

### With the command

When you turn on **Tailscale**, **Settings → Tailscale** shows the command with the server's own port, for example with the default port 41532:

```bash
tailscale serve --https=443 --set-path=/ http://127.0.0.1:41532
```

1. Start the server.
2. Run the command in Terminal. **Keep the Terminal window open while your devices connect.** Forwarding stops when the command stops.
3. Paste the `https://` address that the command printed in the **HTTPS address** field below the command, and click **Save address**. You can do this while the server runs; it restarts with the address.

In the standalone server's management panel, settings are saved only while the server is stopped, so the order there is different. The command doesn't need the server running:

1. Run the command and keep its window open.
2. Paste the `https://` address it printed in **HTTPS address** in **Settings → General**, and save.
3. Start the server.

To stop it, press Control-C in that Terminal window. Closing the window also stops it, but you can't see the result.

The App Store app has no `tailscale` command, so the panel shows the command with the app's own executable, for example:

```bash
"/Applications/Tailscale.app/Contents/MacOS/Tailscale" serve --https=443 --set-path=/ http://127.0.0.1:41532
```

See [Tailscale's command-line reference](https://tailscale.com/docs/reference/tailscale-cli?tab=macos).

### Why the two differ

The switch's forwarding stays on until you turn the switch off, and the panel always shows it. The command is a simpler stopgap: it runs only while its window is open, so it can't keep forwarding without you seeing it.

### Servers without a screen

For the standalone server on a machine without a desktop, run the same command under the same service manager that runs the server. The standalone server prints the command for each server, and its management panel shows it in **Settings → General**.

To stop, stop the forwarding first, check with `tailscale serve status --json` that the port is gone (see below), and only then stop the server. Then no other program can take the server's port while Tailscale still forwards to it.

### What stays on

Forwarding stays on when you stop the server or quit Eagle, until you turn it off. While the server is stopped, if another app uses the same port, devices allowed to reach this Mac in your tailnet can reach that app. Those are your own devices, other members of your tailnet that your access rules allow, and people you shared this Mac with. Turn **Tailscale** off when you won't use it for a while, and before you let another app use that port.

### How to turn forwarding off

- In the panel: turn off **Tailscale** in **Settings → Tailscale**, whether the server runs or not. A forwarding left on while the switch is off has its line there, with a **Turn off** link when the plugin can remove it, and **Server Status** shows one line that points there.
- Without the panel: let `P` be the HTTPS port of your address (443 when the address has no port, 8443 for `https://…ts.net:8443`). First run `tailscale serve status --json` and check that port `P` has only one mount, at `/`, to `http://127.0.0.1:<port>`, where `<port>` is the server's port. Then run, in the same macOS account, with the same `P`:

  ```bash
  tailscale serve --bg --https=P --set-path=/ off
  ```

  For example, `tailscale serve --bg --https=8443 --set-path=/ off` for an address ending in `:8443`. If port `P` has other mounts, they belong to something else. Leave them alone.

### How to check that the command has stopped

Run `tailscale serve status --json`. The HTTPS port must appear neither at the top level nor under `Foreground`.

### Limits

- One `https://` address per server. Within one configuration (the plugin's settings and the standalone server's `standalone.json`), two servers can't use the same Tailscale name with different ports, because sign-ins don't tell ports apart: use the ports of one server, or separate configurations.
- The switch changes a forwarding only after you confirm, and only one that has exactly the shape it makes: one mount at `/` to this server's port. It can't tell who made such a forwarding, so one made by hand with the same shape is treated the same way. It never turns on `tailscale funnel`.
- Accounts: if this Mac switches to another Tailscale account while the plugin is changing forwarding, the change can land in that other account. Tailscale itself can switch accounts on its own and apply the change to the account it switched to. The change then replaces that other account's Serve settings with the ones the plugin checked in this account: forwardings and other Serve settings that existed only in the other account can be lost. The plugin can't detect or prevent this; the `tailscale serve` command has the same limit. If the panel says the account changed, check `tailscale serve status --json` in each account.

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
- With the command: the Terminal window is still open.
- The panel says "Another app is listening on port <port>, and Tailscale forwards … to it": click **Turn off** on that line, or stop that app.
- A line under the switch that starts with "Connection check failed" says what went wrong when this Mac tried the address. The check runs right after the switch turns on and each time the server starts. To check again, restart the server. With the command, with an address of another device, or after a start without the Tailscale address, there is no check; click the Endpoint in **Server Status** to open the address in your browser instead (after a start without the address, restart the server first).

## 7. Moving from built-in HTTPS

Built-in HTTPS (your own certificate files, for example made with mkcert) was removed. A server whose settings still turn it on doesn't start: nothing listens on its port, and the certificate and key files are not read. The settings keep `httpsEnabled`, `httpsCertPath` and `httpsKeyPath` as they are until you choose one of the ways below, and the files themselves are never changed or deleted.

**In the plugin and the standalone panel**, Server Status shows "This server used built-in HTTPS, which was removed. It won't start until you choose how devices connect." with **Set up Tailscale**, **Use without encryption…** and **Close**:

- **Set up Tailscale** turns built-in HTTPS off only after you confirm the Tailscale address saved in the settings. It asks "Use the saved Tailscale address?"; **Use this address** turns built-in HTTPS off and saves that address. The server stays stopped, and the panel says "Built-in HTTPS is off. Start the server to connect."; start it as usual. If the address can't be used (for example it isn't a valid `https://<name>.ts.net` address, or there is no user with a password), nothing changes and the panel says why.
  - Without a saved address, it opens the settings where you save one first: **Settings → Tailscale** in the plugin (turn on **Tailscale**, which uses this Mac's name, or, where the plugin can't read the name, enter the address and save it), **Settings → General** in the standalone panel. Then choose **Set up Tailscale** again.
  - To use another address, save it there first, then choose **Set up Tailscale** again. In the plugin, **Change address** in the question opens **Settings → Tailscale** where it has an address field; where the plugin uses this Mac's name, there is no field and no **Change address**.
  - Where the plugin uses this Mac's name, the address in the question is the name Tailscale reports when you choose **Set up Tailscale**. When you confirm, the plugin reads the name again: if Tailscale then reports another name, or can't confirm it (for example because Tailscale is disconnected), nothing changes and the plugin says so; choose **Set up Tailscale** again. As at every start, the plugin reads the name again when you start the server.
  - Where the plugin switches to entering the address by hand, as it does with the App Store version of Tailscale (see [Set up](#3-set-up)), there is no name to compare: confirming saves the address shown in the question.
  - Saving settings, starting the server and the **Tailscale** switch never turn built-in HTTPS off.
- **Use without encryption…** asks first, then turns built-in HTTPS off; the server stays stopped until you start it. Devices on the same network connect over plain HTTP. A saved Tailscale address is cleared; where the server listens stays as it was.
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

With the Tailscale address on this Mac's Tailscale name, Activity shows each device's own Tailscale address. The server takes it from the one `X-Forwarded-For` line that Tailscale Serve sends, and only for requests that come in at that address. So each device has its own row, can be blocked on its own, and has its own sign-in lockout per user name. There is no setting for it.

With a saved address that isn't a Tailscale name, such as one for your own reverse proxy, every device appears as this computer (`127.0.0.1`) by default. They share one row, can't be blocked one by one, and share the sign-in lockout per user name. The panel has no switch for this; `trustForwardedFor` in the settings file turns it on (see the [plugin spec](EAGLE_PLUGIN_SPEC.md)). It works only with a front end that replaces the `X-Forwarded-For` header with the one address it saw, as Tailscale Serve does. A front end that adds its address to the header the device sent is not supported: everyone coming through it appears as this computer.

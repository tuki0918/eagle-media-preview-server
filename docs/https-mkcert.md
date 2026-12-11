# HTTPS and mkcert CA Operations

HTTPS protects the login password and session cookie on the network. The plugin needs two PEM files:

- `TLS Cert`: the certificate file
- `TLS Key`: the matching private key file

For local/LAN use, `mkcert` is the recommended way to create a trusted development certificate.

## 1. Install mkcert

```sh
brew install mkcert
mkcert -install
```

`mkcert -install` creates a local root CA on the Mac that runs the command.

## 2. Create a certificate for your endpoint

```sh
mkcert 127.0.0.1 localhost 192.168.x.x
```

Replace `192.168.x.x` with your server's LAN IP address. If that IP changes, create a new certificate that includes the new IP.

Alternatively, you can use a hostname instead of a LAN IP:

```sh
mkcert 127.0.0.1 localhost hostname.local
```

Replace `hostname.local` with the hostname you use to access the server, such as the value set in **Settings → Connection → Same network → Network name**. The hostname must resolve to the server through DNS or mDNS; `mkcert` only creates the certificate and does not configure name resolution.

The certificate is valid only for the IP addresses and hostnames passed to `mkcert`. The browser URL must match one of them. For example, a certificate created for `192.168.1.20` will not be valid when opening `https://192.168.1.30:41532`.

Either command above creates files like:

```text
127.0.0.1+2.pem      -> set as TLS Cert
127.0.0.1+2-key.pem  -> set as TLS Key
```

Keep the `*-key.pem` file private. It is the TLS private key.

## 3. Enable HTTPS in the plugin

1. Open the plugin settings.
2. Set `TLS Cert` to the generated `.pem` file.
3. Set `TLS Key` to the generated `-key.pem` file.
4. Turn on `HTTPS`.

The Endpoint URL and QR code switch to `https://...`, and session cookies use `Secure; HttpOnly; SameSite=Lax`.

## 4. Trust the mkcert root CA on other devices

To avoid browser certificate warnings on another device, that device must trust the mkcert root CA. Only copy `rootCA.pem`; do not copy or share `rootCA-key.pem`.

On the Mac that created the certificate:

```sh
mkcert -CAROOT
```

This prints the folder containing:

```text
rootCA.pem      -> copy this to other devices
rootCA-key.pem  -> keep this private on the Mac that created it
```

### macOS

For another Mac, copy `rootCA.pem` to that Mac, open it in Keychain Access, add it to the System keychain, and set it to Always Trust.

### Windows

Copy `rootCA.pem` to the Windows device. If the certificate picker does not show `.pem` files, rename the copy to `mkcert-rootCA.crt`; do not change the file contents. Open the certificate, choose `Install Certificate`, then install it for either the current user or local machine in:

```text
Trusted Root Certification Authorities
```

Restart the browser after installing the CA. If Windows, Chrome, or Edge still shows a warning, confirm the browser URL host exactly matches the IP address or hostname included in the `mkcert` command.

### iPhone and iPad

Send `rootCA.pem` to the device, install the downloaded profile, then enable full trust in:

```text
Settings > General > About > Certificate Trust Settings
```

### Android

Copy `rootCA.pem` to the device. If the file picker does not show `.pem` files, rename the copy to `mkcert-rootCA.crt`; do not change the file contents. Install it as a CA certificate from the Android security settings. The exact path varies by device, but it is usually under:

```text
Settings > Security > Encryption & credentials > Install a certificate > CA certificate
```

or:

```text
Settings > Security & privacy > More security settings > Encryption & credentials > Install a certificate > CA certificate
```

Android may require a screen lock before installing a CA certificate, and it may show a warning that network traffic can be inspected by trusted certificates. This is expected for a user-installed local CA. Browser access should trust certificates created by that CA after installation, but some Android apps do not trust user-installed CAs.

Without trusting the root CA, HTTPS still encrypts the connection, but browsers will show a certificate warning.

## Notes and cautions

- Files you can copy to other devices:
  - `rootCA.pem`: install this on another Mac, Windows PC, iPhone, iPad, or Android device so it trusts mkcert certificates.
  - A renamed copy such as `mkcert-rootCA.crt`: use this only when Windows or Android does not show `.pem` files in the certificate picker.
- Files you must not share:
  - `*-key.pem`: the private key for this plugin server's HTTPS certificate.
  - `rootCA-key.pem`: the private key for the mkcert root CA. If this leaks, anyone with the key can create certificates trusted by devices where `rootCA.pem` is installed.
- Recreate the certificate when the Endpoint URL host changes, such as when the LAN IP changes, you switch from `localhost` to a LAN IP, or you start using a custom hostname.
- Include every hostname or IP address you plan to open in the browser in the `mkcert` command.
- `TLS Cert` and `TLS Key` must be a matching pair generated by the same `mkcert` command.
- Keep `*-key.pem` and `rootCA-key.pem` private. Do not send them to other devices, commit them to Git, or share them.
- Other devices only need `rootCA.pem` installed and trusted. They do not need the site certificate or private key.
- If Chrome still shows a warning after trusting `rootCA.pem`, confirm the URL host matches the certificate and restart the browser.
- If the Endpoint URL changes from `http://...` to `https://...`, use the new URL or refresh the QR code before testing.

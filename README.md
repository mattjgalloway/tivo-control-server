# TiVo control server

[![Test](https://github.com/mattjgalloway/tivo-control-server/actions/workflows/test.yml/badge.svg)](https://github.com/mattjgalloway/tivo-control-server/actions/workflows/test.yml) · [MIT license](LICENSE)

Run an authenticated HTTP API for TiVo DVRs on your own network. This server is independent of Homebridge. It uses Node.js 22.13+ (including built-in SQLite) and a pinned revision of node-tivo.

## Try the server without a TiVo

```sh
git clone https://github.com/mattjgalloway/tivo-control-server.git
cd tivo-control-server
npm ci
npm test
```

The tests launch a temporary authenticated server and a [simulated TiVo](https://github.com/mattjgalloway/node-tivo#simulator) on loopback. No account or real device settings are required. For an interactive session, start `node node_modules/node-tivo/test/simulator.js` in another terminal and configure the box at `127.0.0.1:31339`.

## Setup

1. Enable network remote control on each DVR. Run `npm ci` in this directory.
2. Copy `example-config.json` to `config.json`. Restrict read access to your account, for example with `chmod 600 config.json`.
3. Run `node generate_oauth.js` and use the generated client ID and secret. Choose a unique username and long, random password. Set the exact callback URLs used by your client. HTTPS is required except for localhost callbacks.
4. Set each DVR's name, address and port. Run `npm start`. By default the service listens on `127.0.0.1:3000`.
5. To listen outside loopback, set `host` to a trusted LAN address and add the following top-level TLS configuration. Use paths relative to the working directory or absolute paths. Only include a passphrase if the key is encrypted.

```json
{
  "ssl": {
    "key": "key.pem",
    "cert": "cert.pem",
    "passphrase": "replace-me"
  }
}
```

Keep the server on a trusted network. Do not commit credentials, TLS keys or SQLite files. The login page and API share a single configured account. Anyone with a valid token can control all configured boxes.

## Upgrading

Back up your existing configuration and stop the old server first. Check the new loopback default, set an explicit host for LAN access and replace any example credentials. The new server starts a separate `grants.sqlite` database. Old tokens and authorization codes are not imported. Sign in again, then securely retire the old `oauth.sqlite` file. Changing account or client credentials invalidates existing tokens. The new store keeps keyed token digests.

The legacy password grant is disabled by default. If a trusted older client still needs it, explicitly set `oauth.allowPasswordGrant` to `true` while migrating. Prefer the authorization code flow below.

## Authorization

- Open `GET /auth/authorize` in the browser with query parameters `response_type=code`, `client_id`, an exact registered `redirect_uri` and a fresh random `state`. Use PKCE with `code_challenge` and `code_challenge_method=S256`. The browser must accept the login form cookie.
- After sign-in, validate the returned state. Exchange the single-use code at `POST /auth` using form encoding, HTTP Basic client credentials, `grant_type=authorization_code`, `code`, the same `redirect_uri` and the matching `code_verifier` when using PKCE.
- Send the access token in the `Authorization: Bearer …` header to the device routes. To refresh, send form fields `grant_type=refresh_token` and `refresh_token` to `POST /auth` with client credentials. Store the replacement token pair. The old pair is revoked.
- Authentication failures are rate limited. Protect local configuration and use HTTPS for remote access.

## Device API

| Request | Behaviour |
| --- | --- |
| GET /devices or /device/list | List configured devices with their existing IDs, names, addresses and ports |
| GET /device/:deviceId/state | Return `{"state":true}` or `{"state":false}` |
| POST /device/:deviceId/state | Send a JSON boolean, e.g. `{"state":true}` |
| GET /device/:deviceId/channel | Return the current channel as a string |
| POST /device/:deviceId/channel | Send a numeric channel, e.g. `{"channel":"101"}` |

URL-encode each ID as a path segment. IDs depend on the configured device order and name. Writes return `{"result":"success"}` after verification. Invalid input returns 400, unknown devices or missing channels return 404 and communication failures return 502. A connected but silent DVR is assumed to be in standby. Power transitions use a single toggle followed by another status check.

## Example request

Once your OAuth client has obtained an access token, load it into `TIVO_TOKEN` in your local shell. Keep it out of source control, shared logs and shell history. The following read-only example uses Node.js and the default loopback server.

```js
async function readChannel() {
    const base = 'http://127.0.0.1:3000';
    const headers = { Authorization: 'Bearer ' + process.env.TIVO_TOKEN };
    async function get(path) {
        const response = await fetch(base + path, { headers });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        return response.json();
    }
    const [box] = await get('/devices');
    if (!box) throw new Error('No DVR configured');
    const device = '/device/' + encodeURIComponent(box.id);
    console.log(box.name, await get(device + '/channel'));
}
readChannel().catch(console.error);
```

A fresh simulator returns channel `101`. If you see 401, refresh the token or sign in again. If you see 502, check the configured address, network control setting and whether another remote is connected.

## Development

Run `npm test` and `npm audit`. Tests use temporary databases, local HTTP and the node-tivo simulator. To try it manually, run `node node_modules/node-tivo/test/simulator.js` separately and set the DVR address to `127.0.0.1`. Verify power, standby and channel timing on hardware before relying on automation.

## Release checks

Run the Test workflow manually on GitHub or push a version tag starting with `v`. After all test jobs succeed, the workflow attaches an npm archive to the run. Publication is a separate step.

# gd-odproxy

A lightweight Node.js HTTP proxy for Geometry Dash Webport. It routes requests through OpenDash by default, with direct upstream access available as an explicit opt-in.

## Requirements

- Node.js 22 or newer
- No third-party npm dependencies

## Run locally

```sh
npm test
npm start
```

The server listens on `0.0.0.0:10000` by default. Set `PORT` to change the port.

## Configuration

Set `UPSTREAM_MODE` to select the upstream transport:

- `opendash` (default): route requests through `https://opendashweb.com/odproxy/`.
- `direct`: connect directly to the approved upstream host.

```sh
UPSTREAM_MODE=direct PORT=10000 npm start
```

The `/healthz` endpoint is available for health checks. Proxy requests use `/odproxy/<approved-host>/<path>?<query>`.

## Allowed upstream domains

The proxy accepts these domains and their subdomains: `boomlings.com`, `robtopgames.org`, `ngfiles.com`, `newgrounds.com`, `geometrydashfiles.b-cdn.net`, `geometrydashcontent.b-cdn.net`, `geometrydashfiles.com`, `geode-sdk.org`, `songfilehub.com`, and `gdmobilewrlist.com`. Redirect destinations are checked against the same allowlist.

Browser origins are restricted to `gd-webport.pages.dev` and its subdomains, plus localhost for development. Browser cookies and hop-by-hop headers are not forwarded. Request bodies are limited to 32 MiB, and at most two request bodies remain buffered while ODProxy waits for upstream response headers; incoming HTTP bodies are streamed into that bounded reader. The 30-second upstream timeout applies only until response headers arrive; downloads and audio streams are allowed to finish afterward, while client-disconnect cancellation remains active. Byte-range requests and partial-content responses are forwarded for media seeking and resumable downloads.

Upstream HTTP statuses are preserved, including common gateway-specific statuses (520–527, 598, and 599). Error responses include an `X-Proxy-Error-Description` header, exposed to approved browser origins. Network, TLS, and upstream-timeout failures return structured JSON errors with a category, stable error code, explanation, and upstream hostname. WebSocket close code `1005` is identified as a transport code—not an HTTP status—and reported separately. ODProxy-generated redirect errors are identified separately from statuses returned by the next hop.

When a browser opens a proxied URL directly and the response is an HTTP error, ODProxy returns a JSON diagnostic report instead of the upstream error body. It shows the ODProxy, OpenDash, and (when verifiable) Boomlings status. Normal API requests retain the original upstream response body.

Every proxied response includes diagnostic headers:
- `X-ODProxy-Status`: `200` means ODProxy successfully received an HTTP response from its configured next hop; local failures use their own status (for example, `502` or `504`).
- `X-ODProxy-Response-Status`: the HTTP status ODProxy returns to the client.
- `X-OpenDash-Status`: the HTTP status received from OpenDash, or `not-used` in direct mode.
- `X-Boomlings-Status`: the actual Boomlings status in direct mode, or a status explicitly reported by OpenDash. If OpenDash does not expose it, the value is `not-reported`; ODProxy never guesses it.

Example: `X-ODProxy-Status: 200`, `X-OpenDash-Status: 502`, `X-Boomlings-Status: not-reported` means ODProxy reached OpenDash, but OpenDash returned an error and did not report Boomlings' status. These headers are exposed to approved browser origins.

## Docker

```sh
docker build -t gd-odproxy .
docker run --rm -p 10000:10000 gd-odproxy
```

## Tests

```sh
npm test
```

Tests use Node.js's built-in test runner and do not require external services.

## License

No license has been specified. Third-party services and content remain the property of their respective owners.

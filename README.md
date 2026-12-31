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

Proxy requests use `/odproxy/<approved-host>/<path>?<query>`. The health endpoint is `/healthz`.

## Allowed upstream domains

The proxy accepts these domains and their subdomains: `boomlings.com`, `robtopgames.org`, `ngfiles.com`, `newgrounds.com`, `geometrydashfiles.b-cdn.net`, `geometrydashcontent.b-cdn.net`, `geometrydashfiles.com`, `geode-sdk.org`, `songfilehub.com`, and `gdmobilewrlist.com`. Redirect destinations are checked against the same allowlist.

Browser origins are restricted to `gd-webport.pages.dev` and its subdomains, plus localhost for development. Browser cookies and hop-by-hop headers are not forwarded. Request bodies are limited to 32 MiB. Upstream requests have a 30-second timeout. Byte-range requests and partial-content responses are forwarded for media seeking and resumable downloads.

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

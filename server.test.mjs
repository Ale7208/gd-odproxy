import test from "node:test";
import assert from "node:assert/strict";
import { createProxyHandler, createProxyServer } from "./server.mjs";
import http from "node:http";

const base = "https://gd-webport-proxy.example/odproxy/";


test("forwards byte range requests and preserves partial-content headers", async () => {
  let capturedRange;
  const handler = createProxyHandler({ upstreamMode: "direct", fetchImpl: async (_url, init) => {
    capturedRange = init.headers.get("range");
    return new Response("audio-bytes", {
      status: 206,
      headers: {
        "Content-Type": "audio/mpeg",
        "Content-Length": "11",
        "Content-Range": "bytes 0-10/100",
        "Accept-Ranges": "bytes",
      },
    });
  }});
  const response = await handler(new Request(base + "audio.ngfiles.com/song.mp3", {
    headers: { Range: "bytes=0-10" },
  }));
  assert.equal(capturedRange, "bytes=0-10");
  assert.equal(response.status, 206);
  assert.equal(response.headers.get("content-type"), "audio/mpeg");
  assert.equal(response.headers.get("content-length"), "11");
  assert.equal(response.headers.get("content-range"), "bytes 0-10/100");
  assert.equal(response.headers.get("accept-ranges"), "bytes");
  assert.equal(await response.text(), "audio-bytes");
});

test("returns 504 when the upstream exceeds the configured timeout", async () => {
  const handler = createProxyHandler({
    upstreamMode: "direct",
    upstreamTimeoutMs: 20,
    fetchImpl: async (_url, init) => await new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
    }),
  });
  const response = await handler(new Request(base + "www.boomlings.com/database/getGJLevels21.php", {
    headers: { Origin: "https://gd-webport.pages.dev" },
  }));
  assert.equal(response.status, 504);
  const body = await response.json();
  assert.equal(body.code, "UPSTREAM_TIMEOUT");
  assert.equal(body.category, "timeout");
  assert.equal(body.diagnostics.odproxyStatus, 504);
  assert.equal(body.diagnostics.openDashStatus, "not-used");
  assert.equal(body.diagnostics.boomlingsStatus, "no-http-response");
  assert.equal(response.headers.get("x-odproxy-status"), "504");
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
});

test("removes stale compression metadata when fetch returns a decoded body", async () => {
  const handler = createProxyHandler({ upstreamMode: "direct", fetchImpl: async () => new Response("decoded-payload", {
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Encoding": "gzip",
      "Content-Length": "18",
    },
  }) });
  const response = await handler(new Request(base + "www.boomlings.com/file.bin"));
  assert.equal(response.headers.get("content-encoding"), null);
  assert.equal(response.headers.get("content-length"), null);
  assert.equal(await response.text(), "decoded-payload");
});

test("clears the upstream timeout after response headers so long downloads can finish", async () => {
  let upstreamSignal;
  const handler = createProxyHandler({
    upstreamMode: "direct",
    upstreamTimeoutMs: 10,
    fetchImpl: async (_url, init) => {
      upstreamSignal = init.signal;
      return new Response(new ReadableStream({
        async start(controller) {
          await new Promise(resolve => setTimeout(resolve, 50));
          controller.enqueue(new TextEncoder().encode("complete-download"));
          controller.close();
        },
      }));
    },
  });
  const response = await handler(new Request(base + "audio.ngfiles.com/song.mp3"));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(upstreamSignal.aborted, false);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "complete-download");
});

test("health endpoint responds without contacting an upstream", async () => {
  const handler = createProxyHandler({ upstreamMode: "direct", fetchImpl: async () => { throw new Error("unexpected fetch"); } });
  const response = await handler(new Request("https://proxy.example/healthz"));
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "ok");
});

test("reports detailed DNS transport errors", async () => {
  const handler = createProxyHandler({ upstreamMode: "direct", fetchImpl: async () => {
    throw Object.assign(new Error("lookup failed"), { code: "ENOTFOUND" });
  } });
  const response = await handler(new Request(base + "www.boomlings.com/database/getGJLevels21.php", {
    headers: { Origin: "https://gd-webport.pages.dev" },
  }));
  assert.equal(response.status, 502);
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  const body = await response.json();
  assert.equal(body.code, "DNS_LOOKUP_FAILED");
  assert.equal(body.details, "The upstream hostname could not be resolved.");
  assert.equal(body.httpStatus, "Bad Gateway");
  assert.equal(body.diagnostics.odproxyStatus, 502);
  assert.equal(body.diagnostics.openDashStatus, "not-used");
  assert.equal(body.diagnostics.boomlingsStatus, "no-http-response");
});

test("recognizes WebSocket close code 1005 as a transport code, not HTTP", async () => {
  const handler = createProxyHandler({ upstreamMode: "direct", fetchImpl: async () => {
    throw Object.assign(new Error("WebSocket closed without a status"), { code: 1005 });
  } });
  const response = await handler(new Request(base + "www.boomlings.com/database/getGJLevels21.php"));
  assert.equal(response.status, 502);
  const body = await response.json();
  assert.equal(body.transportCode, 1005);
  assert.equal(body.category, "websocket");
  assert.match(body.message, /not an HTTP status/i);
});

test("maps OpenDash-style routes and preserves query, method, body and content type", async () => {
  let captured;
  const handler = createProxyHandler({ upstreamMode: "direct", fetchImpl: async (url, init) => {
    captured = { url, method: init.method, body: init.body, contentType: init.headers.get("content-type") };
    return new Response("-1", { status: 200, headers: { "Content-Type": "text/plain" } });
  }});
  const response = await handler(new Request(base + "www.boomlings.com/database/getGJLevels21.php?type=0", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", "Origin": "https://gd-webport.pages.dev" },
    body: "gameVersion=22&binaryVersion=51",
  }));
  assert.equal(captured.url, "https://www.boomlings.com/database/getGJLevels21.php?type=0");
  assert.equal(captured.method, "POST");
  assert.equal(await new Response(captured.body).text(), "gameVersion=22&binaryVersion=51");
  assert.equal(captured.contentType, "application/x-www-form-urlencoded");
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "-1");
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
});

test("routes approved requests through OpenDash when configured as the upstream", async () => {
  let captured;
  const handler = createProxyHandler({ upstreamMode: "opendash", fetchImpl: async (url, init) => {
    captured = { url, origin: init.headers.get("origin"), referer: init.headers.get("referer"), method: init.method };
    return new Response("-1", { status: 200 });
  }});
  const response = await handler(new Request(base + "www.boomlings.com/database/getGJLevels21.php?type=0", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "gameVersion=22",
  }));
  assert.equal(captured.url, "https://opendashweb.com/odproxy/www.boomlings.com/database/getGJLevels21.php?type=0");
  assert.equal(captured.origin, "https://opendashweb.com");
  assert.equal(captured.referer, "https://opendashweb.com/");
  assert.equal(captured.method, "POST");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-odproxy-status"), "200");
  assert.equal(response.headers.get("x-odproxy-response-status"), "200");
  assert.equal(response.headers.get("x-opendash-status"), "200");
  assert.equal(response.headers.get("x-boomlings-status"), "not-reported");
  assert.equal(await response.text(), "-1");
});

test("reports Boomlings status only when OpenDash explicitly supplies it", async () => {
  const handler = createProxyHandler({ upstreamMode: "opendash", fetchImpl: async () => new Response("OpenDash error", {
    status: 502,
    headers: { "X-Boomlings-Status": "403" },
  }) });
  const response = await handler(new Request(base + "www.boomlings.com/database/getGJLevels21.php", {
    headers: { Origin: "https://gd-webport.pages.dev" },
  }));
  assert.equal(response.status, 502);
  assert.equal(response.headers.get("x-odproxy-status"), "200");
  assert.equal(response.headers.get("x-odproxy-response-status"), "502");
  assert.equal(response.headers.get("x-opendash-status"), "502");
  assert.equal(response.headers.get("x-boomlings-status"), "403");
  assert.match(response.headers.get("access-control-expose-headers"), /X-Boomlings-Status/i);
});

test("marks Boomlings status as not reported when OpenDash omits it", async () => {
  const handler = createProxyHandler({ upstreamMode: "opendash", fetchImpl: async () => new Response("OpenDash error", { status: 502 }) });
  const response = await handler(new Request(base + "www.boomlings.com/database/getGJLevels21.php"));
  assert.equal(response.headers.get("x-odproxy-status"), "200");
  assert.equal(response.headers.get("x-opendash-status"), "502");
  assert.equal(response.headers.get("x-boomlings-status"), "not-reported");
});

test("shows a readable layer-by-layer report when an error URL is opened in a browser", async () => {
  const handler = createProxyHandler({ upstreamMode: "opendash", fetchImpl: async () => new Response("OpenDash gateway error", { status: 502 }) });
  const response = await handler(new Request(base + "www.boomlings.com/database/getGJLevels21.php", {
    headers: { Accept: "text/html" },
  }));
  assert.equal(response.status, 502);
  const body = await response.json();
  assert.equal(body.layers.odproxy.status, 200);
  assert.equal(body.layers.opendash.status, 502);
  assert.equal(body.layers.boomlings.status, "not-reported");
  assert.equal(body.returnedResponse.status, 502);
  assert.equal(response.headers.get("content-type"), "application/json; charset=utf-8");
});

test("routes the legacy Geometry Dash content CDN directly when OpenDash is the configured upstream", async () => {
  let captured;
  const handler = createProxyHandler({ upstreamMode: "opendash", fetchImpl: async (url, init) => {
    captured = { url, method: init.method };
    return new Response("legacy audio", { status: 200, headers: { "Content-Type": "audio/mpeg" } });
  }});
  const response = await handler(new Request(base + "geometrydashcontent.b-cdn.net/legacy/song.mp3"));
  assert.equal(captured.url, "https://geometrydashcontent.b-cdn.net/legacy/song.mp3");
  assert.equal(captured.method, "GET");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "audio/mpeg");
  assert.equal(response.headers.get("x-opendash-status"), "not-used");
  assert.equal(response.headers.get("x-boomlings-status"), "not-applicable");
  assert.equal(await response.text(), "legacy audio");
});

test("uses OpenDash by default when no upstream mode is configured", async () => {
  let capturedUrl;
  const handler = createProxyHandler({ fetchImpl: async (url) => {
    capturedUrl = url;
    return new Response("-1", { status: 200 });
  }});
  const response = await handler(new Request(base + "www.boomlings.com/database/getGJLevels21.php"));
  assert.equal(capturedUrl, "https://opendashweb.com/odproxy/www.boomlings.com/database/getGJLevels21.php");
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "-1");
});
test("supports host-only paths and read-only GET requests", async () => {
  let captured;
  const handler = createProxyHandler({ upstreamMode: "direct", fetchImpl: async (url, init) => {
    captured = { url, method: init.method };
    return new Response("ok");
  }});
  const response = await handler(new Request(base + "boomlings.com"));
  assert.equal(captured.url, "https://boomlings.com/");
  assert.equal(captured.method, "GET");
  assert.equal(await response.text(), "ok");
});

test("rejects arbitrary hosts and host lookalikes before fetching", async () => {
  let calls = 0;
  const handler = createProxyHandler({ upstreamMode: "direct", fetchImpl: async () => { calls++; return new Response("bad"); } });
  for (const path of ["evil.test/a", "boomlings.com.evil.test/a", "evilboomlings.com/a"]) {
    const response = await handler(new Request(base + path));
    assert.equal(response.status, 403);
  }
  assert.equal(calls, 0);
});

test("accepts Geometry Dash and Newgrounds service subdomains", async () => {
  const seen = [];
  const handler = createProxyHandler({ upstreamMode: "direct", fetchImpl: async (url) => { seen.push(new URL(url).hostname); return new Response("ok"); } });
  for (const host of ["www.boomlings.com", "robtopgames.org", "audio.ngfiles.com", "www.newgrounds.com", "geometrydashfiles.b-cdn.net", "geometrydashcontent.b-cdn.net", "api.geode-sdk.org"]) {
    const response = await handler(new Request(base + host + "/"));
    assert.equal(response.status, 200, host);
  }
  assert.equal(seen.length, 7);
});

test("handles preflight for Pages previews and downloaded HTML", async () => {
  const handler = createProxyHandler({ upstreamMode: "direct", fetchImpl: async () => { throw new Error("preflight reached upstream"); } });
  for (const origin of ["https://gd-webport.pages.dev", "https://feat-preview.gd-webport.pages.dev", "null"]) {
    const response = await handler(new Request(base + "www.boomlings.com/test.php", {
      method: "OPTIONS",
      headers: { Origin: origin, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" },
    }));
    assert.equal(response.status, 204);
    assert.equal(response.headers.get("access-control-allow-origin"), "*");
    assert.match(response.headers.get("access-control-allow-methods"), /POST/);
  }
});

test("rejects unrelated browser origins", async () => {
  const handler = createProxyHandler({ upstreamMode: "direct", fetchImpl: async () => new Response("unexpected") });
  const response = await handler(new Request(base + "www.boomlings.com/", {
    headers: { Origin: "https://attacker.example" },
  }));
  assert.equal(response.status, 403);
  assert.equal(response.headers.get("access-control-allow-origin"), null);
});

test("follows redirects only within the allowed host list", async () => {
  const calls = [];
  const handler = createProxyHandler({ upstreamMode: "direct", fetchImpl: async (url, init) => {
    calls.push({ url, method: init.method });
    if (calls.length === 1) return new Response(null, { status: 302, headers: { Location: "/database/next.php" } });
    return new Response("redirected");
  }});
  const response = await handler(new Request(base + "www.boomlings.com/database/start.php", { method: "POST", body: "x=1" }));
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "redirected");
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, "https://www.boomlings.com/database/next.php");
  assert.equal(calls[1].method, "GET");
});

test("labels blocked redirects as ODProxy-generated and preserves the actual next-hop status", async () => {
  const handler = createProxyHandler({ upstreamMode: "direct", fetchImpl: async () =>
    new Response(null, { status: 302, headers: { Location: "https://attacker.example/collect" } })
  });
  const response = await handler(new Request(base + "www.boomlings.com/start.php"));
  assert.equal(response.status, 502);
  assert.equal(response.headers.get("x-odproxy-status"), "502");
  assert.equal(response.headers.get("x-odproxy-response-status"), "502");
  assert.equal(response.headers.get("x-opendash-status"), "not-used");
  assert.equal(response.headers.get("x-boomlings-status"), "302");
  assert.equal(response.headers.get("x-proxy-error-description"), "ODProxy blocked an upstream redirect to a host outside its allowlist.");
  assert.match(await response.text(), /redirect target is not allowed/i);
});

test("does not attribute a blocked OpenDash redirect error to Boomlings", async () => {
  const handler = createProxyHandler({ upstreamMode: "opendash", fetchImpl: async () =>
    new Response(null, { status: 302, headers: { Location: "https://attacker.example/collect" } })
  });
  const response = await handler(new Request(base + "www.boomlings.com/start.php"));
  assert.equal(response.status, 502);
  assert.equal(response.headers.get("x-odproxy-status"), "502");
  assert.equal(response.headers.get("x-opendash-status"), "302");
  assert.equal(response.headers.get("x-boomlings-status"), "not-reported");
  assert.equal(response.headers.get("x-proxy-error-description"), "ODProxy blocked an upstream redirect to a host outside its allowlist.");
});

test("browser diagnostics identify locally generated redirect failures", async () => {
  const handler = createProxyHandler({ upstreamMode: "direct", fetchImpl: async () =>
    new Response(null, { status: 302, headers: { Location: "https://attacker.example/collect" } })
  });
  const response = await handler(new Request(base + "www.boomlings.com/start.php", {
    headers: { Accept: "text/html" },
  }));
  const body = await response.json();
  assert.equal(body.layers.odproxy.status, 502);
  assert.match(body.layers.odproxy.result, /generated this error/i);
  assert.equal(body.layers.opendash.status, "not-used");
  assert.equal(body.layers.boomlings.status, 302);
});

test("labels redirect-limit responses as generated by ODProxy", async () => {
  let calls=0;
  const handler = createProxyHandler({ upstreamMode: "direct", fetchImpl: async () => {
    calls++;
    return new Response(null, { status: 302, headers: { Location: "/next" } });
  } });
  const response = await handler(new Request(base + "www.boomlings.com/start.php"));
  assert.equal(calls, 9);
  assert.equal(response.status, 508);
  assert.equal(response.headers.get("x-odproxy-status"), "508");
  assert.equal(response.headers.get("x-boomlings-status"), "302");
  assert.equal(response.headers.get("x-proxy-error-description"), "ODProxy stopped the request after exceeding the upstream redirect limit.");
});

test("does not forward browser cookies or origin headers upstream", async () => {
  let captured;
  const handler = createProxyHandler({ upstreamMode: "direct", fetchImpl: async (url, init) => {
    captured = init.headers;
    return new Response("ok");
  }});
  await handler(new Request(base + "www.boomlings.com/", {
    headers: { Cookie: "session=private", Origin: "https://gd-webport.pages.dev", Referer: "https://gd-webport.pages.dev/" },
  }));
  assert.equal(captured.has("cookie"), false);
  assert.equal(captured.has("origin"), false);
  assert.equal(captured.has("referer"), false);
});

test("preserves standard and gateway-specific HTTP errors with readable descriptions", async () => {
  for (const [status, description] of [
    [404, "The upstream returned HTTP 404 (Not Found)."],
    [429, "The upstream returned HTTP 429 (Too Many Requests)."],
    [503, "The upstream returned HTTP 503 (Service Unavailable)."],
    [520, "The upstream returned an unknown server error."],
    [521, "The upstream web server is down."],
    [522, "The connection to the upstream web server timed out."],
    [523, "The upstream server is unreachable."],
    [524, "The upstream connected but did not respond in time."],
    [525, "The TLS handshake with the upstream failed."],
    [526, "The upstream TLS certificate is invalid."],
    [527, "The upstream gateway reported a Railgun error."],
    [598, "A network read timeout occurred."],
    [599, "A network connection timeout occurred."],
  ]) {
    const handler = createProxyHandler({ upstreamMode: "direct", fetchImpl: async () => new Response("upstream error", {
      status,
      headers: { "Content-Type": "text/plain", "X-Upstream": "yes", "Set-Cookie": "session=private" },
    }) });
    const response = await handler(new Request(base + "www.boomlings.com/"));
    assert.equal(response.status, status);
    assert.equal(response.headers.get("x-odproxy-status"), "200");
    assert.equal(response.headers.get("x-odproxy-response-status"), String(status));
    assert.equal(response.headers.get("x-opendash-status"), "not-used");
    assert.equal(response.headers.get("x-boomlings-status"), String(status));
    assert.equal(response.headers.get("x-proxy-error-description"), description, String(status));
    assert.equal(response.headers.get("x-upstream"), "yes");
    assert.equal(response.headers.get("set-cookie"), null);
    assert.equal(await response.text(), "upstream error");
    if (status === 521) assert.equal(response.statusText, "Web Server Is Down");
  }
});


test("strips sensitive custom headers when a redirect changes origin", async () => {
  const calls = [];
  const handler = createProxyHandler({ upstreamMode: "direct", fetchImpl: async (url, init) => {
    calls.push({ url, headers: new Headers(init.headers) });
    if (calls.length === 1) return new Response(null, {
      status: 302,
      headers: { Location: "https://audio.ngfiles.com/file.mp3" },
    });
    return new Response("audio");
  }});
  const response = await handler(new Request(base + "www.boomlings.com/start.php", {
    headers: {
      Authorization: "Bearer private",
      "X-API-Key": "private-key",
      "X-Auth-Token": "private-token",
      "X-Session-Token": "private-session",
      "X-Trace-Id": "trace-123",
    },
  }));
  assert.equal(response.status, 200);
  assert.equal(calls.length, 2);
  for (const name of ["authorization", "x-api-key", "x-auth-token", "x-session-token"]) {
    assert.equal(calls[1].headers.has(name), false, name);
  }
  assert.equal(calls[1].headers.get("x-trace-id"), "trace-123");
});

test("rejects request bodies larger than the 32 MiB limit", async () => {
  const handler = createProxyHandler({ upstreamMode: "direct", fetchImpl: async () => {
    throw new Error("oversized body reached upstream");
  }});
  const body = "x".repeat(32 * 1024 * 1024 + 1);
  const response = await handler(new Request(base + "www.boomlings.com/upload.php", {
    method: "POST",
    body,
  }));
  assert.equal(response.status, 413);
  assert.match(await response.text(), /too large/i);
});

test("aborts an upstream request when the HTTP client disconnects", async () => {
  let upstreamSignal;
  let markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  const server = createProxyServer({
    fetchImpl: async (_url, init) => {
      upstreamSignal = init.signal;
      markStarted();
      return await new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => {
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        }, { once: true });
      });
    },
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const request = http.get({
    host: "127.0.0.1",
    port: address.port,
    path: "/odproxy/www.boomlings.com/database/getGJLevels21.php",
  });
  request.on("error", () => {});
  await started;
  request.destroy();
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(upstreamSignal.aborted, true);
  await new Promise(resolve => server.close(resolve));
});


test("preserves HEAD when following a 303 redirect", async () => {
  const methods = [];
  const handler = createProxyHandler({ upstreamMode: "direct", fetchImpl: async (_url, init) => {
    methods.push(init.method);
    if (methods.length === 1) return new Response(null, { status: 303, headers: { Location: "/next" } });
    return new Response(null, { status: 200 });
  }});
  const response = await handler(new Request(base + "www.boomlings.com/start.php", { method: "HEAD" }));
  assert.equal(response.status, 200);
  assert.deepEqual(methods, ["HEAD", "HEAD"]);
});

test("removes stale length metadata and cancels the replaced upstream diagnostic body", async () => {
  let canceled = false;
  const handler = createProxyHandler({ upstreamMode: "direct", fetchImpl: async () => new Response(
    new ReadableStream({ cancel() { canceled = true; } }),
    { status: 502, headers: { "Content-Length": "9876", "Content-Type": "text/html" } },
  )});
  const response = await handler(new Request(base + "www.boomlings.com/start.php", {
    headers: { Accept: "text/html" },
  }));
  assert.equal(response.status, 502);
  assert.equal(response.headers.get("content-length"), null);
  assert.equal(response.headers.get("content-type"), "application/json; charset=utf-8");
  assert.equal(canceled, true);
  assert.equal((await response.json()).returnedResponse.status, 502);
});

test("attributes redirect-chain statuses to the hop that actually returned them", async () => {
  let calls = 0;
  const handler = createProxyHandler({ upstreamMode: "direct", fetchImpl: async () => {
    calls++;
    if (calls === 1) return new Response(null, {
      status: 302,
      headers: { Location: "https://audio.ngfiles.com/song.mp3" },
    });
    return new Response("audio", { status: 206 });
  }});
  const response = await handler(new Request(base + "www.boomlings.com/start.php"));
  assert.equal(response.status, 206);
  assert.equal(response.headers.get("x-odproxy-status"), "200");
  assert.equal(response.headers.get("x-opendash-status"), "not-used");
  assert.equal(response.headers.get("x-boomlings-status"), "302");
});

test("keeps the OpenDash status when a redirect continues through a direct CDN hop", async () => {
  let calls = 0;
  const handler = createProxyHandler({ upstreamMode: "opendash", fetchImpl: async (url) => {
    calls++;
    if (url.startsWith("https://opendashweb.com/")) return new Response(null, {
      status: 302,
      headers: { Location: "https://geometrydashcontent.b-cdn.net/song.mp3" },
    });
    return new Response("audio", { status: 206 });
  }});
  const response = await handler(new Request(base + "www.boomlings.com/start.php"));
  assert.equal(response.status, 206);
  assert.equal(response.headers.get("x-opendash-status"), "302");
  assert.equal(response.headers.get("x-boomlings-status"), "not-reported");
});

test("bounds concurrent buffered request bodies and streams incoming HTTP bodies once", async () => {
  let started = 0;
  let releaseReads;
  const readsGate = new Promise(resolve => { releaseReads = resolve; });
  const handler = createProxyHandler({ upstreamMode: "direct", fetchImpl: async () => new Response("ok") });
  const requests = Array.from({ length: 5 }, () => handler(new Request(base + "www.boomlings.com/upload.php", {
    method: "POST",
    body: new ReadableStream({
      type: "bytes",
      async pull(controller) {
        started++;
        await readsGate;
        controller.enqueue(new TextEncoder().encode("payload"));
        controller.close();
      },
    }),
    duplex: "half",
  })));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(started, 2);
  releaseReads();
  const responses = await Promise.all(requests);
  assert.deepEqual(responses.map(response => response.status), [200, 200, 200, 200, 200]);
});


test("streams HTTP request bodies into the single bounded body reader", async () => {
  let receivedBody;
  const server = createProxyServer({
    upstreamMode: "direct",
    fetchImpl: async (_url, init) => {
      receivedBody = await new Response(init.body).text();
      return new Response("ok");
    },
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const result = await new Promise((resolve, reject) => {
    const request = http.request({
      host: "127.0.0.1",
      port: address.port,
      path: "/odproxy/www.boomlings.com/upload.php",
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    }, response => {
      const chunks = [];
      response.on("data", chunk => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    request.on("error", reject);
    request.end("levelData=streamed-body");
  });
  assert.deepEqual(result, { status: 200, body: "ok" });
  assert.equal(receivedBody, "levelData=streamed-body");
  await new Promise(resolve => server.close(resolve));
});


test("does not trust upstream headers as ODProxy-generated redirect metadata", async () => {
  const handler = createProxyHandler({ upstreamMode: "direct", fetchImpl: async () => new Response("upstream body", {
    status: 502,
    headers: {
      "X-ODProxy-Internal-Error": "redirect_target_not_allowed",
      "X-ODProxy-Next-Hop-Status": "302",
    },
  }) });
  const response = await handler(new Request(base + "www.boomlings.com/start.php"));
  assert.equal(response.status, 502);
  assert.equal(response.headers.get("x-odproxy-status"), "200");
  assert.equal(response.headers.get("x-boomlings-status"), "502");
  assert.equal(response.headers.get("x-proxy-error-description"), "The upstream returned HTTP 502 (Bad Gateway).");
  assert.equal(response.headers.get("x-odproxy-internal-error"), null);
  assert.equal(await response.text(), "upstream body");
});

test("preserves the original upstream error when HTML has quality zero", async () => {
  const handler = createProxyHandler({ upstreamMode: "direct", fetchImpl: async () => new Response("original upstream error", {
    status: 404,
    headers: { "Content-Type": "text/html", "Content-Length": "23" },
  }) });
  const response = await handler(new Request(base + "www.boomlings.com/start.php", {
    headers: { Accept: "application/json, text/html;q=0" },
  }));
  assert.equal(response.status, 404);
  assert.equal(response.headers.get("content-type"), "text/html");
  assert.equal(await response.text(), "original upstream error");
});

test("describes the configured timeout without hardcoding thirty seconds", async () => {
  const handler = createProxyHandler({
    upstreamMode: "direct",
    upstreamTimeoutMs: 20,
    fetchImpl: async (_url, init) => await new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
    }),
  });
  const response = await handler(new Request(base + "www.boomlings.com/start.php"));
  const body = await response.json();
  assert.equal(body.message, "The upstream did not send response headers before the configured timeout.");
});


test("reports the failing redirect hop when a later OpenDash request fails", async () => {
  const handler = createProxyHandler({ upstreamMode: "opendash", fetchImpl: async url => {
    if (url.startsWith("https://geometrydashcontent.b-cdn.net/")) return new Response(null, {
      status: 302,
      headers: { Location: "https://www.boomlings.com/database/getGJLevels21.php" },
    });
    throw Object.assign(new Error("DNS lookup failed"), { code: "ENOTFOUND" });
  }});
  const response = await handler(new Request(base + "geometrydashcontent.b-cdn.net/legacy/song.mp3"));
  assert.equal(response.status, 502);
  const body = await response.json();
  assert.equal(body.upstreamHost, "www.boomlings.com");
  assert.equal(body.diagnostics.openDashStatus, "no-http-response");
  assert.equal(body.diagnostics.boomlingsStatus, "unknown");
  assert.equal(response.headers.get("x-opendash-status"), "no-http-response");
  assert.equal(response.headers.get("x-boomlings-status"), "unknown");
});


test("retains the earlier Boomlings redirect status when the next direct host fails", async () => {
  const handler = createProxyHandler({ upstreamMode: "direct", fetchImpl: async url => {
    if (url.startsWith("https://www.boomlings.com/")) return new Response(null, {
      status: 302,
      headers: { Location: "https://audio.ngfiles.com/song.mp3" },
    });
    throw Object.assign(new Error("DNS lookup failed"), { code: "ENOTFOUND" });
  }});
  const response = await handler(new Request(base + "www.boomlings.com/start.php"));
  assert.equal(response.status, 502);
  const body = await response.json();
  assert.equal(body.upstreamHost, "audio.ngfiles.com");
  assert.equal(body.diagnostics.openDashStatus, "not-used");
  assert.equal(body.diagnostics.boomlingsStatus, "302");
  assert.equal(response.headers.get("x-boomlings-status"), "302");
});


test("keeps request-body memory slots until upstream response headers arrive", async () => {
  let upstreamStarted = 0;
  let releaseUpstream;
  const upstreamGate = new Promise(resolve => { releaseUpstream = resolve; });
  const handler = createProxyHandler({
    upstreamMode: "direct",
    fetchImpl: async () => {
      upstreamStarted++;
      await upstreamGate;
      return new Response("ok");
    },
  });
  const requests = Array.from({ length: 5 }, () => handler(new Request(base + "www.boomlings.com/upload.php", {
    method: "POST",
    body: "payload",
  })));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(upstreamStarted, 2);
  releaseUpstream();
  const responses = await Promise.all(requests);
  assert.deepEqual(responses.map(response => response.status), [200, 200, 200, 200, 200]);
});

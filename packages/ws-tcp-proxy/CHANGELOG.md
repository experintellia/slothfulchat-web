# Changelog

- **Security: `ws` 8.23.** Fixes a way for a client to exhaust the proxy's
  memory by flooding it with pings. Update if your proxy is reachable from
  the internet.

## 0.9.1 — 2026-08-15

- Same app as 0.9.0, re-released because 0.9.0's packages never reached npm:
  a bug in our publish workflow made it read each tarball's path as a GitHub
  repository name. Nothing changed in the code — if you are already on 0.9.0,
  there is nothing here for you.

## 0.9.0 — 2026-08-15

- **Security, for hosted bridges:** an IP resolved for an allowlisted chatmail
  domain is now authorized only for the client that resolved it. Before, any
  client's lookup opened that address's mail ports for *everyone* on the
  bridge — which matters whenever an allowlisted domain shares an address with
  unrelated services.
- The bridge now bounds what a single client can consume: a 256 KB frame cap,
  512 tunnels overall and 16 per client (`MAX_CONNECTIONS`,
  `MAX_CONNECTIONS_PER_IP`), 120 new connections/min per client, connect, idle
  and lifetime deadlines on tunnels (`TUNNEL_CONNECT_MS`, `TUNNEL_IDLE_MS`), a
  ping that reaps clients which vanished without closing, and backpressure in
  both directions so a slow peer can no longer make the bridge buffer the
  difference in memory. The unfurl endpoint additionally serves at most four
  previews at once.
- New `TRUST_PROXY=1`: behind a TLS reverse proxy every client otherwise looks
  like the proxy and shares one limit budget. Set it only where your proxy
  overwrites `X-Forwarded-For` — a client that can set the header itself would
  bypass the limits.
- **Breaking, for hosted bridges:** the bridge now binds `127.0.0.1` instead of
  every interface. If you host one for others, set `HOST=0.0.0.0` (or your
  interface address) — and it will only start with a `CHATMAIL_ALLOWLIST`, since
  a network-reachable bridge without one is an open relay to any mail server.
  Local use is unaffected.
- A malformed WebSocket frame (e.g. an unmasked client frame) no longer kills
  the whole bridge process, taking every other user's connection with it.
- Unfurl logs no longer print the target URL's path or query string, only its
  scheme and host. If you host a bridge for other people, their share and
  session tokens are no longer sitting in your logs.
- Unfurl now refuses every non-globally-routable address, not just the common
  private ones — documentation, benchmark, multicast and reserved ranges are
  blocked too — and one absolute deadline (20 s, `UNFURL_DEADLINE_MS`) now
  covers redirects, page and image together, so a slow-drip server can't hold
  a request open indefinitely.

## 0.6.0 — 2026-07-15

- Unfurl SSRF fix: the private-IP guard only recognized the dotted form of
  IPv4-mapped IPv6 addresses (`::ffff:127.0.0.1`), so the hex-compressed form
  (`::ffff:a9fe:a9fe`) was treated as public and a literal-IP target like
  `http://[::ffff:a9fe:a9fe]/` could reach `169.254.169.254` (cloud metadata)
  and other internal hosts through the `/unfurl` fetcher. The check now uses
  `node:net` `BlockList`, which normalizes IPv4-mapped IPv6 against the IPv4
  rules and closes every mapped form.

## 0.4.0 — 2026-07-10

<!-- the two entries below shipped in the 0.4.0 tarball; the first was
     mislabeled "Unreleased" in its copy of this file -->

- New unfurl endpoint: `GET /unfurl?url=…` on the same port returns OpenGraph
  metadata + the `og:image` (base64) as JSON with permissive CORS, the
  fallback for the webapp's link previews on CORS-blocked sites. A hardened
  preview fetcher in a second file (`unfurl.mjs`), not a tunnel: GET-only,
  private/loopback IPs refused at the socket's own lookup, per-hop redirect
  re-checks, size caps, timeout, rate limit. Enabled by default on an
  allow-all bridge, disabled once `CHATMAIL_ALLOWLIST` is set (a vetted hosted
  bridge shouldn't silently fetch arbitrary pages); `UNFURL=1` / `UNFURL=0`
  overrides.
<!-- the /dns/localhost entry was originally written as 0.3.1 on 2026-07-09,
     but never tagged or published under that number; renumbered to ride the
     v0.4.0 release train -->
- `/dns/localhost` is now answered with a hardcoded loopback reply
  (`127.0.0.1`, `::1`) without querying the resolver and regardless of any
  allowlist, so the web app's bridge-reachability health check works
  everywhere (`localhost` lives in `/etc/hosts`, not DNS). The loopback IPs
  only reach `/tcp` when `localhost` is explicitly on `CHATMAIL_ALLOWLIST`.

## 0.1.2 — 2026-07-07

- Rename `CHATMAIL_WHITELIST` to `CHATMAIL_ALLOWLIST`. The old name still
  works as a fallback but logs a deprecation warning.

## 0.1.1 — 2026-07-07

- README: the download-one-file path needs a local `npm install ws`
  (Node's built-in WebSocket is client-only; a server still needs `ws`).

## 0.1.0 — 2026-07-07

- Initial release: WebSocket→TCP bridge (`/dns/{host}`, `/tcp/{ip}/{port}`),
  IMAP/SMTP ports only, optional `CHATMAIL_WHITELIST`.

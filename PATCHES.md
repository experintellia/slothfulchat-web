# What we changed compared to upstream

The vendored upstreams (`vendor/core` = chatmail core, `vendor/deltachat-desktop`)
are never modified in place — every change lives as a `git format-patch` file
under `patches/core` and `patches/desktop`. This file is the human-readable
summary of that patch stack: what we changed and why, without reading diffs.

Each entry references its patch file by directory and number, e.g. `core/1004`
= `patches/core/1004-wasm-IMAP-SMTP-through-a-WebSocket-TCP-proxy.patch`.

Numbers are in two ranges. **0001–0999 are fixes for upstream bugs**: they
apply on plain upstream with nothing but earlier fixes under them, so one can be
sent upstream as is, or deleted once upstream has it, without touching the rest.
Fixes for our own features (webimap, chunked downloads) don't count. **1000 and
up is everything else**, in apply order. A commit in `build/<stack>` joins the
first range by carrying a `Patch-Range: upstream-fix` trailer and sitting below
every other commit.

**Numbers are permanent.** `scripts/update-patches.sh` keeps each patch's number
whenever it regenerates the stack, matching it by subject, or by its diff when
only the subject was reworded. A removed or folded patch leaves a gap, and a new
patch takes the next free number after the one before it; a number the old stack
used is never handed to a different patch. When there is no free number (a
patch inserted between two consecutive ones, or a reorder), it stops;
`RENUMBER=1 scripts/update-patches.sh` then numbers by position, and the
references here and in `docs/` need updating by hand. CI fails on any
`core/NNNN` or `desktop/NNNN` that names no patch file
(`scripts/check-patch-refs.mjs`), so a reference to a removed patch can't go
unnoticed.

**Fork strings are not in the patches.** New English-only UI strings go in
`packages/web-app/fork-strings.json`. `assemble.mjs` merges them into
`dist/locales/_untranslated_en.json`, and fails if upstream gains a key with
the same name. `desktop/1069` adds those keys to `TranslationKey` so `tx()`
calls still type-check. Every patch that added strings appended them to the
same spot in upstream's `_locales/_untranslated_en.json`, so any two PRs with
new strings conflicted. CI now rejects a desktop patch that touches that file.

> **Keeping this up to date:** refresh this file **on every release** (see
> [RELEASING.md](RELEASING.md)). The routine: list `patches/core` and
> `patches/desktop`, diff against the references here, and fold every new or
> removed patch into the fitting section — each patch file starts with its
> commit message, which is usually all you need to read.

The same distinction is carried into the generated JSON-RPC documentation, so a
reader does not have to come here to find out whether an API is upstream's or
ours. CI does this for you — the build runs `pnpm mark-fork-api` between
`pnpm apply-patches` and the `cargo test` that generates the bindings. Run it by
hand only when generating docs locally, and in that same slot: it needs
`build/core`'s per-patch commits to attribute lines, and `cargo test` is what
turns `///` into both the TypeScript JSDoc and the OpenRPC descriptions, so
marking any later marks nothing. It adds a line like

```
/// 🦥 slothfulchat-web fork: added by core/1018.
```

to the doc comment of every RPC method, type, variant and field the patch stack
*substantively* touches — in the throwaway `build/core` worktree only, never in
`patches/` or `vendor/`. It derives the marks from `git blame` against the
submodule pin, so they name the responsible patch, say whether it was *added*
(the item does not exist upstream) or *changed* (it does, and its signature,
body or attributes are partly ours), and cannot drift out of date. An item that
differs from upstream only in its doc comments, its blank lines or its
formatting gets no mark at all — a 🦥 that fires on a reworded `///` or a
rustfmt reflow is one readers learn to skip. Both generators read those same
`///` comments, so the marks reach the TypeScript client (hence typedoc's HTML
and the `.d.ts` an IDE hovers) and the OpenRPC spec alike.

`pnpm verify-fork-marks` then checks that they actually arrived — per symbol, in
every one of those surfaces — and fails the build otherwise. It is not
belt-and-braces: the marks pass through four generators, and losing them is
silent at every step. It has happened once already, to the RPC methods alone,
while the type marks kept working and made the output look fine.

## Running in the browser at all (the port itself)

The bulk of `patches/core` makes a native Rust mail core compile and run on
`wasm32-unknown-unknown`. These aren't features, they're the reason the fork
exists:

- **Build surface** — native-only dependencies are target-gated, tokio is
  swapped for a browser-shim facade, and rusqlite is upgraded to a version
  with first-class wasm/SQLite support. `core/1000`
- **Clocks** — `SystemTime::now()`/`Instant::now()` abort on wasm, so
  everything reads the JS clock instead, including rustls certificate
  validation during the TLS handshake. `core/1001`, `core/1005`
- **Filesystem** — `std::fs` doesn't exist in the browser; blob storage and
  directory listing route through the project's memfs/OPFS shim, and the
  account lockfile is skipped as on iOS. `core/1003`, `core/1006`
- **Networking** — browsers can't open TCP sockets, so IMAP/SMTP tunnels
  through a local WebSocket→TCP proxy; TLS still terminates inside wasm, the
  proxy only ever sees ciphertext. HTTP requests go through the browser's
  `fetch()`. Both transports live in `crates/tokio-wasm-shim` (`tokio::net`);
  the patches only wire core to them. SOCKS/shadowsocks proxying is stubbed
  out. `core/1002`, `core/1004`
- **Realtime relay** — iroh runs unmodified on wasm (relay-only, over the
  browser's WebSocket), but webxdc realtime channels learn their relay from
  IMAP METADATA, which the webimap transport doesn't have, so those accounts
  were stuck on n0's public relays. A new `iroh_relay` config names the relay
  and wins over METADATA; the offline realtime e2e test points it at a local
  `iroh-relay`. `core/1027`
- **Backups** — file-based backup export/import reimplemented for the wasm
  VFS (sqlite-wasm-rs has no `sqlcipher_export`, so the database bytes are
  swapped at the VFS level; encrypted backups stay unsupported on wasm). The
  import waits for the OPFS mirror to drain before it returns, so its
  100%-progress event means "durable" rather than "unpacked" — both the file
  import and the second-device transfer receive go through that one place —
  and the last 15% of the progress range is reserved for that drain, so
  the wait is something the bar shows rather than dead time behind a bar that
  already looks full. `core/1007`, `core/1023`
- **Account creation** — a new account replayed every migration past the
  baseline schema, each one committing separately, and on OPFS a commit is a
  batch of slow sync-access-handle writes (~1.7s per account; the same
  migrations take ~52ms against the in-memory VFS, so it is write count, not
  CPU). A new account's database file is now pre-filled from an already
  migrated one, generated from the built wasm at build time
  (`scripts/gen-account-template.mjs`) rather than checked in. Existing
  databases are untouched, and the template is optional and self-correcting:
  absent or built before a migration landed, the account just migrates the
  remaining way. `core/1022`
- **Crypto offload** — PGP key generation, encryption and decryption ran
  inline on the core worker (wasm has no real `spawn_blocking`), so every
  jsonrpc call queued behind them — up to ~1s on phones for account creation,
  and seconds for a large message. The tokio facade gains a JS offload bridge
  and the four crypto call sites hand the work to a web-worker pool running
  the same wasm build, falling back to the inline path whenever the pool is
  unregistered, dead, erroring or too slow; decrypted messages are re-encoded
  at the OpenPGP packet level so core still verifies signatures itself.
  Native builds unchanged. `core/1019`

## New features

- **webxdc apps run in the browser** — upstream's browser edition can't run
  them at all. Each app instance gets its own origin,
  `<salt>m<msgId>.webxdc.<app-host>`, so the browser's same-origin policy walls
  it off from the chat (whose origin holds the whole database) and from every
  other app. The origin serves three static files: a bootstrap page the app
  posts the unzipped `.xdc` into, and a service worker that serves it from the
  Cache API with Electron's webxdc CSP set on every response at serve time
  (so the app can't plant a CSP-less document in its own cache). A second
  `<meta>` CSP pins the chat app's `frame-src` to this host's webxdc origins,
  which is what stops an app from navigating its own frame off-site with data
  in the URL. `webxdc.js` is upstream's Electron preload over `postMessage`
  instead of IPC (with its update-replay race fixed). On a desktop each app
  gets a window of its own (an app window in an installed PWA, a popup in a
  browser); on phones and tablets it floats in the page, full screen on a
  phone, where the back gesture closes it. Realtime channels work over iroh's
  relay-only browser transport. Links an app opens go through the chat app
  (web links are shown and asked about first). A risk notice comes before the
  first start of each app, and a "Warn before opening webxdc apps" switch in
  Settings › Chats turns it off; deleting a message, chat or account wipes
  the apps' storage from inside their origins. The frontend already drives
  `runtime.openWebxdc` and friends; the switch is the one desktop patch, the
  realtime relay config the one core patch. See [WEBXDC.md](WEBXDC.md).
  `packages/web-app/src/webxdc*.ts`, `desktop/1071`, `core/1027`
- **webxdc member list and avatars** (experimental, not in upstream) — ports
  Simon Laux's unmerged core branch `simon/webxdc-memberlist-and-avatars`:
  `get_webxdc_memberlist` returns `(user id, display name)` for each chat
  member with a key plus self, the user id being the per-app hash `selfAddr`
  already uses, and `get_webxdc_blob` serves `__webxdc__/avatar/<id>.jpg` as
  that member's profile image, so contact ids never reach the app. Two changes
  from the branch: members go by the name they set themselves, never the
  user's private nickname for them, and self by its display name, not the
  localized "Me".
  The app side exposes it as `webxdc.getMemberList()`, only with "Webxdc apps
  can see chat members" switched on in Settings → Experimental, and serves an
  avatar to any app that knows the member's id. Upstream candidate once the API
  is agreed. `core/1028`, `desktop/1072`, `packages/web-app/src/webxdc*.ts`
- **OpenRPC document for the JSON-RPC API** — one attribute. The
  `deltachat-jsonrpc` crate already enables yerpc's `openrpc` feature and
  every API type already derives `schemars::JsonSchema`, so the generator was
  compiled in and fully fed; `#[rpc]` just never set `openrpc_outdir`, and
  without it yerpc emits no generator at all. With it, the existing
  `cargo test -p deltachat-jsonrpc` writes `typescript/generated/openrpc.json`
  (177 methods, 40 schemas, doc comments carried through as descriptions) next
  to the TypeScript bindings it already writes there, from the same impl block.
  Nothing new lands in the tree — `generated/` is gitignored. We publish it at
  `/api-docs/openrpc.json`. Good upstream candidate: it is a one-line change
  to an unused switch, no new dependency, and native builds are unaffected.
  `core/1021`
- **Custom voice-message player controls** — play/pause
  button, seek bar, elapsed/total time and a 1×/1.5×/2× speed pill (the rate
  is global, so every voice message plays at the chosen speed) replace the
  native `<audio>` controls on voice/audio messages. The existing playback
  architecture (force-muted per-bubble mirror + global singleton, one-at-a-time
  playback, auto-advance) is untouched — the custom controls only drive the
  local element. Always on — the native-controls fallback and its setting
  were retired once the player had shipped (#209).
  Phase two adds a canvas waveform (peaks computed lazily: fetch → decode →
  128-bucket RMS normalized to the recording's 95th percentile on the main
  thread, ~4s budget,
  silent fallback to the plain bar — playback never waits on it), remembered
  per-message playback position (restored on return, cleared on natural end),
  seek positions actually carried onto the global player (scrub-before-play
  now works), a live rolling waveform in the recorder's level meter, and
  on-device User Timing profiling of peak generation surfaced in Diagnostics
  ("measure first" — no peak cache until the numbers demand it, see issue
  A2.5). The bars are rounded, 3px wide at a fixed pitch (count follows the
  bubble width), and the played colour sweeps through a bar instead of
  jumping a whole bar at a time (`desktop/1046`). Phase three upgrades the global mini-player: the same custom
  controls drive the singleton directly (waveform, time, speed), plus a
  clickable sender line (avatar + name + chat) that jumps to the message,
  and `navigator.mediaSession` wiring (lock-screen/hardware play, pause,
  seek, next = the existing auto-advance) — lock-screen metadata is
  privacy-suppressed by default; a setting (Settings → Notifications,
  beside "show notification content" — same lock-screen exposure) opts into
  sender details (forum 5423). The final phase polishes recording:
  pause/resume that yields one contiguous MP3 (same LAME encoder, frames
  simply stop flowing while paused), preview-before-send in the same
  custom player (send / re-record / discard), press-and-hold with
  slide-left-to-cancel and slide-up-to-lock (a quick tap still toggles
  like before), and a microphone picker in the recording row (shown with multiple inputs; Jitsi-style live level on the active
  device only — no extra streams; hot-switching mid-recording keeps the MP3
  contiguous; the choice persists, with stale-device fallback). The aborting
  "no input" alert becomes an inline non-aborting "No sound — check
  your microphone" hint after ~3s of silence, with the picker right next to
  it as the remedy. All phases of the voice-messages epic (#120);
  screenshot loop: `node scripts/shot-voice-player.mjs` (SILENT_WAV=… for
  the warning, MOBILE=1 for phone-width shots). Also: bubbles
  adopt the singleton's position on remount (upstream #6378), phone-width
  layout, a two-row player (full-width waveform, time + speed below), and a
  slim under-navbar strip on the single-column mobile layout (issue #137 —
  the chat-list bar is hidden there while a chat is open; the strip stays
  visible in both views, reserves its space instead of covering content,
  and demotes the waveform to a 2px progress hairline), and per-message
  player identity via an inert `#msg=<id>` src fragment, so a forwarded
  copy of a voice message no longer plays and auto-advances in lockstep
  with the original (peaks stay cached once per underlying file). A diagonal
  up-and-left flick cancels rather than locks (the live pointermove handler
  goes through the same `classifyGesture` as release), and
  `MicRecorder.start()` closes the `AudioContext` it opened when
  `getUserMedia` rejects (repeated denials otherwise hit the browser's
  concurrent-context cap). "Record without noise filtering" (noise
  suppression, echo cancellation and auto gain off; advisory) is a switch in
  Settings → Experimental → Composer rather than a recorder control: the
  recording row only exists while a take is running, and the setting applies
  to the next one (issue #179). That leaves room for the phone row to fit
  pause, mic, timer, level meter, picker and 40px Cancel/OK buttons on one
  line. A "Test the microphone" row next to the switch records a 5s clip,
  plays it back and reports whether the browser honored the constraints. It
  records first and plays after rather than monitoring live, because the
  usual fix for feedback howl is echo cancellation, which this setting turns
  off. `desktop/1046` – `desktop/1048`
- **Video player: Video.js skin, hotkeys, floating mini player** — chat
  videos (bubbles and the fullscreen viewer) use Video.js 10's packaged skin
  (`@videojs/react`) instead of native `<video controls>`: controls that
  auto-hide while playing (the native ones covered the bottom of the frame),
  YouTube-style hotkeys while the player has focus, touch gestures and an
  error dialog for undecodable formats. Bubbles are sized from the sent
  dimensions; one medium plays at a time across videos and the voice
  singleton; volume is remembered. A playing video that scrolls out of view
  or whose chat is left continues in a draggable floating window (top corner,
  clear of the composer); scrolling back to the bubble, or "Show in Chat",
  pulls it back inline at the same spot. Our own UI goes into the player as
  children of the packaged skin and fades with its controls: the mini
  player's buttons (no title bar; close and "Show in Chat" styled like the
  skin's own, with its tooltips), the video bubble's time/✓ (under the
  seek bar, no black strip under the player; reactions keep their spot), and
  the fullscreen viewer's own buttons.
  Labels follow the app language: instead of Video.js's I18nProvider (which
  would inline all ~50 locale packs into the unsplit bundle) we feed its
  I18nContext the active language's pack, imported at runtime from
  `videojs-locales/` (copied by web-app's `assemble.mjs`), with our own
  locale strings as a fallback. `desktop/1061` – `desktop/1062`
- **"Jump to message" across profiles** — `useMessage().jumpToMessage` switches
  to the message's profile itself (open its chat, then jump once the list
  mounts) instead of three callers each copying that sequence or, in the video
  mini player, hiding "Show in Chat". `desktop/1063`
- **Native 1:1 calls (audio, video, screen share)** — our own WebRTC peer,
  wire-compatible with real Delta Chat clients (which run
  [`deltachat/calls-webapp`](https://github.com/deltachat/calls-webapp)): raw-SDP
  offer/answer carried over DeltaChat messages, non-trickle ICE. Mic/camera
  selection with mid-call hot-switching, avatar speaking rings, mute, a
  direct-vs-relay indicator, ringtone/vibration, content-free call analytics,
  and a mobile layout. An active call runs in a detached popup window when
  allowed (falling back to an in-page overlay); ringing always stays in the main
  window. Lives mostly in our own `packages/calls` (engine/ui/bridge split) and
  `packages/web-app` wiring — see [`docs/calls.md`](docs/calls.md); the one
  upstream change is un-gating the ChatView call button and the `WhoCanCallMe`
  setting for the browser target. `desktop/1028`
- **Resumable chunked downloads with progress** — "download on demand"
  messages are fetched with IMAP partial FETCH (`BODY.PEEK[]<offset.count>`,
  mandatory RFC 3501) in adaptively-sized chunks (128 KiB doubling to 4 MiB)
  appended to a blobdir staging file: an interrupted download resumes where it
  stopped across reconnects and reloads, the download yields to new-mail
  fetching every 15 s so a big attachment no longer delays incoming messages,
  and a new `DownloadProgress` event drives a live percentage on the message
  bubble (on native platforms peak download memory also drops from
  message-size to chunk-size). Servers without working partial FETCH fall
  back to whole-message downloads with a one-time device-message notice.
  `core/1015`, `desktop/1042`; plus a `Fetch::body_origin()`
  accessor in the vendored async-imap (to be proposed upstream).
- **Stopping a download** — the progress ring of a downloading message has an
  × that stops it (new `abort_download` JSON-RPC call): the queue entry goes,
  the download button comes back, and the running chunk loop stops before its
  next chunk. The staging file stays, so tapping download again resumes where
  it stopped. A whole-message fetch on a server without partial FETCH cannot
  be interrupted and still finishes. `core/1015`, `desktop/1059`
- **HTML email viewer ("Show Full Message…")** — the browser edition of
  desktop's sandboxed email window: a fullscreen in-app dialog whose content
  is DOMPurify-sanitized and rendered in an iframe with an opaque no-script
  origin and its own Content-Security-Policy. Remote images (tracking pixels)
  never touch the network until the user opts in — Never / Once / Always,
  "Always" persisted as the same desktop setting upstream uses and never
  offered for contact requests. Links inside the mail are handled by the app,
  not opened raw: app links (`mailto:`, `openpgp4fpr:`, `dcaccount:`,
  `dclogin:`, `i.delta.chat` invites — desktop's `shouldHandleLinkInMainApp`
  set) run the invite/mailto flow bound to the account the mail was opened
  from (not whatever account is selected when the link is clicked), and
  `http(s)` links go through the app's safe-link path so they get the same
  tracking-parameter stripping a pasted link gets, opened `noreferrer`.
  Lives almost entirely in `packages/web-app` (`static/html-email.html`,
  `src/html-email.ts`, `openMessageHTML` in `src/runtime.ts`); guarded by
  `scripts/test-html-email.mjs` and the `scripts/test-html-email-e2e.mjs`
  end-to-end check. One small desktop change: expose the frontend safe-link
  opener the viewer routes `http(s)` links through (`desktop/1045`). The
  enlarged "Show Full Message…" touch tap target ships in the fork override
  stylesheet (`packages/web-app/static/overrides.css`).
- **webimap transport (madmail)** — a second mail transport speaking
  [madmail](https://github.com/themadorg/madmail)'s WebIMAP/WebSMTP REST API
  over plain HTTPS `fetch()`, so accounts on such servers need no bridge at
  all. Includes the login toggle and the welcome-screen "madmail server"
  entry. When account setup fails, the error alert appends a webimap
  troubleshooting checklist (address/server online, webimap+websmtp enabled,
  CORS headers) — a cross-origin fetch failure is deliberately opaque in the
  browser, and an earlier up-front reachability/CORS probe misdiagnosed
  working servers, so the hints ride on the real error instead. The
  connectivity badge shows Connected after one round-trip and returns to it
  after every poll. `core/1009`, `desktop/1004`, `desktop/1013`
- **Profiling & anonymous usage statistics** — an in-app Diagnostics panel
  (opened from the log dialog) shows on-device startup/RPC timing that never
  leaves the device; PGP timing is measured in the wasm shim
  (`crates/tokio-wasm-shim`, issue #3 Step 0). The official demo instance can
  additionally collect opt-out, cookieless usage stats via Plausible's events
  API from our own bundle (no third-party script, one extra `connect-src`
  origin); self-hosted builds collect nothing. Most events are derived from
  JSON-RPC traffic in `packages/web-app/src`; three desktop hooks add the UI-only
  signals (onboarding welcome, link-preview accept/dismiss, community-channel
  use), the Diagnostics button, and the consent surfaces (welcome-screen opt-out
  checkbox, Settings → Advanced toggle, privacy-policy links in About/welcome).
  `desktop/1024`, `desktop/1025`, `desktop/1026`
- **Attachment details & failure reason in Message Info** — file name, MIME
  type, size, image/video dimensions, audio/video duration; delivery failures
  show as an error banner, and clicking a message's failed-status icon opens
  Message Info instead of a bare alert. `desktop/1010`
- **Hover popovers for read-by and reactions** — hovering the delivery-status
  icon of a *read* outgoing message shows who has read it (avatar, name and a
  relative timestamp); hovering a single reaction lists just the people who
  reacted with that emoji, while the "+N" overflow pill lists the rest. Both
  surface the info already in the Message Info dialog without a
  click, sharing a new `PeopleHoverInfo` component (and an `xSmall` Avatar
  variant). `desktop/1019`
- **Themeable avatars on all messages** — upstream renders avatars only for
  incoming group messages; we render them everywhere but hide the new cases
  by default, so themes can opt in to Rocket.Chat-style avatars on every
  message. Pixel-identical for existing themes. `desktop/1003`
- **Build info in the About dialog** — shows the slothfulchat-web version and
  source commit a deployed instance was built from, with the commit message
  on hover. `desktop/1007`, `desktop/1011`
- **Stickers, including animated Lottie** — Telegram `.tgs` (gzipped Lottie)
  stickers render and send, alongside static ones. Core classifies `.tgs` as a
  sticker and honors the `Chat-Content: sticker` header for file-bearing parts;
  the frontend plays `.tgs` with lottie-web's eval-free player (CSP-safe, with a
  gzip-bomb size cap) in both messages and the composer sticker picker (which
  now lists `.tgs` too). Mirrors ArcaneChat's animated-sticker support.
  `core/1011`, `core/1012`, `desktop/1014`, `desktop/1016`
- **Sticker packs** — packs are stored by the core as rows in
  `slothfulchat_sticker_packs` / `slothfulchat_stickers` that name ordinary,
  deduplicated blobs, instead of upstream's loose files in
  `<account>/stickers/<pack>/`. That puts them in backups and second-device
  transfers (upstream's folder is in neither), makes saving a received
  sticker free, and lets sending one skip the copy. Housekeeping keeps every
  blob a pack names; `test_housekeeping_keeps_sticker_pack_blobs` fails if a
  rebase drops that query. The tables are created with `IF NOT EXISTS`
  outside the numbered migrations, like the reply index; old folder packs
  move in on first use; `misc_get_stickers` / `misc_save_sticker` keep
  working on top. New RPCs manage packs (create, rename, delete, add from
  file or message, move, copy, remove), copy a pack from another profile,
  and list recent chat stickers that are in no pack. Files are checked by
  extension, magic bytes and size before they become stickers. FORK-ONLY:
  if upstream implements packs, migrate to its storage.
  The UI: the sticker tab gets a bottom bar like the emoji picker's
  categories (each pack's first sticker; drop a sticker on one to move it
  there) with Manage at its end; a Manage Stickers dialog (packs, drag and
  drop between them — mouse, or rest a finger and drag on touch — image
  files dropped in from other apps, Move/Copy to, add images, "Recently
  Seen" chat stickers, packs of other profiles, export as zip, emojis per
  sticker — read from StickersBot's `…+<emoji>.webp` file names, written
  back on export, editable with the regular emoji picker); in chats, a received zip holding a pack
  (StickersBot's `<title>/<files>` layout, or flat) shows as a pack card
  with four stickers whose preview and "Add" button open the whole pack
  (big preview per sticker) before adding — checked in the web runtime only
  for downloaded zips up to 15 MiB, once in view, one at a time, cached;
  the empty sticker tab links the Public Bots directory pre-searched for
  "sticker" (hidden with the other community suggestions). Backup export
  notes that other Delta Chat apps don't restore sticker packs.
  Packs and stickers keep a user order (position columns, reorder RPCs):
  reorder by drag or from the menus; drop zones say what a drop will do; a
  zip dropped on a pack fills that pack; touch drags auto-scroll; packs
  collapse; the sticker tab has a "Recently Used" row (per account, in
  localStorage) and remembers the last tab. Animated stickers play only
  while on screen (`desktop/1014`).
  `core/1029`, `desktop/1073`
- **Sticker suggestions** (opt-in: Settings → Experimental → Composer) —
  when the message is exactly one emoji, a strip above the input shows the
  stickers tagged with it; tapping one sends it and clears the input, but
  only if the input still holds just that emoji. Keyboard: ↑ selects a
  sticker (focus stays in the input), ←/→ and Home/End move, Enter or Tab
  send it, ↓ or Esc go back — so Enter without a selection still sends the
  emoji as text. Also fixes `useDraft`
  building a second draft edit in the same event from a stale snapshot.
  `desktop/1075`
- **Export Chat** — the three-dot menu exports the open chat as a
  Telegram-style zip: a standalone `index.html` viewer that renders the chat
  with the app's own stylesheets and message markup (embedded JSON data +
  self-contained renderer, "Save single-file HTML" snapshot button),
  `messages.txt`, the raw jsonrpc data as `messages.json`, and the media
  files next to it; a `manifest.toml` makes the zip double as a webxdc
  viewer app when renamed to `.xdc`. A confirm dialog names what is not
  included (read receipts, full HTML e-mails, webxdc app content) and takes
  an optional date range. The patch is only the menu entry and those dialogs;
  they call `window.__slothfulExportChat`, and everything that builds the zip
  (messages, media, inlined css, viewer, fflate's store-only zip) lives in
  `packages/web-app/src/chat-export.ts`. `desktop/1017`
- **Community suggestions in the New Chat dialog** — pseudo entries below
  "New Group"/"New Channel": "Sloth (Slothful.chat Developer)" opens a chat
  with the developer so users can send feedback and report bugs — it imports
  a baked-in vCard (with the developer's key), so the user can write right
  away without waiting for a SecureJoin handshake, and the first message
  reaches the developer as a contact request; the entry disappears once a
  contact with the developer's address exists (there is a real chat then);
  "Public Bots" opens a searchable directory of community-made bots (name,
  admin, description, language) pulled from
  [deltachat-bot/public-bots](https://github.com/deltachat-bot/public-bots);
  the first open asks for consent to load from that third-party site and
  explains that the bots are community-made, not endorsed by us, and problems
  should be reported in that repo's GitHub issues; a second visit fetches
  without asking (revocable via a settings switch). "Public Channels" opens a
  small dialog linking channel directories (arcanechat.me/channels and
  fedimeteo.com's per-city weather channels). Settings → Chats and Media can
  hide all these entries per user; the `SLOTHFUL_HIDE_PUBLIC_SUGGESTIONS`
  build/customize variable hides them instance-wide including the toggles.
  `desktop/1018`
- **Configurable default chatmail relay** — the welcome-screen "create new
  account" flow (instant onboarding, no scanned QR) creates addresses on the
  chatmail relay named by the `SLOTHFUL_DEFAULT_CHATMAIL` build/customize
  variable (baked into `window.__slothfulConfig.defaultChatmailInstance`), so
  self-hosters can send new sign-ups to their own server. The value may be a
  bare host, a URL, or a `dcaccount:` QR. The welcome-screen consent link
  points at the configured relay and its `/privacy.html` (not upstream's
  default) whenever the account is actually created on it. Unset falls back to
  upstream's default instance; scanned `dcaccount:`/`dclogin:` QR codes still
  override it. `desktop/1020`
- **Relay picker on instant onboarding** — the "create profile" screen shows a
  row (right above the privacy-policy consent) with the chatmail relay the new
  address will be created on, and a button that opens a "Choose a chatmail
  relay" dialog: the default relay first, then the public relays fetched live
  from the relay directory. The directory is JSON from
  [chatmail-relays-mirror](https://github.com/experintellia/chatmail-relays-mirror),
  a dumb automated daily mirror of chatmail.at/relays (the site's markdown
  source repo is private and the site sends no CORS headers, so a browser app
  can read neither directly); the `SLOTHFUL_RELAY_DIRECTORY` build/customize
  variable points the fetch (and the CSP `connect-src` pin, via
  `instance-config.patchCsp`) elsewhere, or `off` disables the picker. The
  consent link follows the choice to the picked relay's `/privacy.html`. Only
  rendered when there is a real choice (more than one relay, no scanned
  `dcaccount:`/`dclogin:` QR); fails soft to no picker when the directory is
  unreachable. Fetching the list is cheap and done up front; each relay is
  probed over the bridge only when the dialog opens (a few at a time through a
  small worker pool, so a large directory doesn't flood a single-process local
  bridge) — it actually opens the relay's IMAP port (:143) through the bridge,
  with a little sonar-ping animation while it does — and the row shows an honest
  state: a round-trip
  latency (colour-coded dot) when the relay answers, otherwise `unreachable`
  (greyed, unselectable). "Otherwise" deliberately includes the case where the
  relay resolves but a hosted bridge's allowlist forbids the tunnel (close
  4003): the real signup would be refused the same way, so it is genuinely
  unreachable through this bridge — a refused probe is never shown as a success.
  A dialog rather than an inline dropdown so the list can't clip against the
  onboarding dialog and the status has room. An "Other relay…" field accepts any
  chatmail relay by hostname. Because these are all chatmail relays, account creation on
  a picked/typed relay skips the classic-email autoconfig probes: the core
  tries the standard chatmail server convention first and only autoconfigures
  if that doesn't connect (see `core/1013`). `desktop/1023`, `core/1013`
- **Add relays from a list, contact scan, or typed domain in the Transports
  dialog** — upstream's "Add transport" only scans a QR code (now labeled
  "Scan relay QR code…" so that's obvious). A second button, "Add from relay
  list…", reuses the onboarding relay-picker dialog: the public directory
  relays (probed with live latency on open, exactly like onboarding) plus a
  new "Relays your contacts use" section — relay domains harvested locally
  from the contact list with per-relay contact counts, already-configured
  transports and directory duplicates filtered out. Contact-derived relays
  are deliberately **not** probed on open: on the web every probe goes
  through the WS bridge, so pinging that set would broadcast a digest of
  your contacts' domains to the bridge operator. A "Measure ping" button is
  the opt-in — clicking it probes those relays and re-sorts the section by
  latency (unreachable last, disabled); until then rows are listed by
  contact count and stay selectable. Picking a relay (or typing one into the
  existing "Other relay…" field) runs the same confirm-and-add flow as the
  QR path (`dcaccount:` + host); the default row preserves an operator's
  URL-form `SLOTHFUL_DEFAULT_CHATMAIL` endpoint exactly like onboarding
  does. A contact's mail domain isn't necessarily a chatmail relay — adding
  one that isn't fails loudly through the existing error alert.
  `desktop/1032`
- **Privacy-preserving link previews** — when the draft contains a URL and no
  image, the composer offers a dismissible ghost to add a preview. Accepting
  fetches the link's OpenGraph metadata (through a bridge with unfurl enabled)
  and renders it into a card image *on the sender's device*, attaching it as
  the message image — so the recipient's client never contacts the link (no
  IP/metadata leak) and every client renders an ordinary text+image message.
  Layout (compact vs large hero) follows the site's metadata and is toggleable
  on the draft; off by default (experimental), enableable in Settings →
  Experimental → Composer.
  The composer affordance's states (idle skeleton, loading shimmer, error
  notice) all share one card silhouette instead of swapping between unrelated
  widgets (#64). `desktop/1022`

- **Composer completion menu (`:emoji:`)** — typing a colon shortcode plus two
  characters opens a scrollable, keyboard-navigable menu above the composer
  (↑/↓ to move, Enter to pick, Esc to dismiss) that inserts the Unicode emoji.
  Matches shortcode, name and keywords over the already-bundled
  `@emoji-mart/data` (no new dependency); a boundary guard keeps it from firing
  inside `http://` or `12:30`. Built as a generic `CompletionProvider` primitive
  so a future `@mention` menu reuses the same machinery. On by default,
  switchable off in Settings → Experimental features. `desktop/1029`

- **Composer completion menu (`/bot commands`)** — the second consumer of that
  generic `CompletionProvider` primitive: in a DM chat, typing `/` opens the
  same menu populated from any `/commands` the contact's bio lists (shown with
  the description text that follows the command in the bio). Parses the bio
  with the same `botcommand` linkify tokenizer that already turns `/commands`
  in a status or message into a clickable chip, so the two features agree on
  what counts as a command. Behind the same Settings → Experimental completion-menu
  toggle as the emoji menu; the bio is read once when the DM opens (not
  refreshed while it stays open). No menu when the contact lists no commands.
  `desktop/1058`

- **Grammar & spelling checker** — the composer can check the draft with
  [Harper](https://writewithharper.com) (English only, wasm on this device)
  or [LanguageTool](https://languagetool.org), like the LibreOffice
  extension or the Obsidian plugin. Needed because the desktop targets run
  with Chromium spellcheck off (no local hunspell dictionary in Electron) and
  a browser add-on can't reach into an Electron/Tauri window; LanguageTool's
  plain `fetch` works on all three. Settings → Experimental → Composer has
  the switch (off by default) and a checker dialog: Harper (the default,
  nothing leaves the device), LanguageTool cloud (free, or Premium username +
  API key) or a self-hosted LanguageTool URL, with a "Check connection" test.
  Harper's `harper.js` is not bundled: the web-app serves it in `harper/`
  (out of the SW precache; cached on first use and kept across updates) and
  the frontend imports it — and its ~15 MB wasm — only once the check is on
  with Harper picked; it lints in a worker. Electron/Tauri don't serve `harper/`, so
  there only LanguageTool works. Issues are underlined in a
  transparent, click-through copy of the text laid over the textarea (a
  textarea can't style parts of its own text), coloured like LanguageTool's
  own UI (red spelling, blue style, amber the rest); clicking or arrowing into
  one opens a suggestion card pointing at that word, with the issue category,
  the explanation, replacement chips and Ignore. Results are carried across
  edits by a prefix/suffix diff so underlines don't flicker while typing. The
  profile bio and group descriptions get the same check (opt-in per field, so
  the proxy-URL field never does). While it is on, those fields opt out of the
  browser's spellcheck and the LanguageTool browser add-on; while it is off
  they behave exactly as before. A server that is down or silent can't slow
  typing: a check gives up after 10 s (more for long text, up to 35 s), and
  after a failure the next one waits 5 s, doubling to 1 min, until one works.
  The CSPs allow `http(s)://*:*/v2/check` — any host/port, that one path, like
  `/unfurl`. `desktop/1065`
  An extra switch, "Check spelling before sending", holds a message back while
  anything is still underlined: Send (button or key) then only opens a hint
  that says why. Ctrl+click, the hint's "Send anyway" or the send key a second
  time sends regardless. `desktop/1070`

- **Emoji style picker** — an "Emoji style" picker under Settings →
  Appearance (browser edition only) chooses which emoji font the app renders
  with, previewing each set in its own face; the emoji-mart composer picker
  follows the choice too, which needs overriding the font-family emoji-mart
  hardcodes inline inside its shadow DOM. The catalogue itself lives in our
  own `packages/web-app/src/emoji-sets.ts` and reaches the frontend through
  the `window.__slothfulchatEmoji` runtime hook, so Electron — which never
  sets that global — renders no picker at all. Alongside it, the bundled
  `@emoji-mart/data` (~Unicode 15) is extended with a generated supplement
  (from emojibase-data, see `scripts/build-emoji-supplement.mjs`) so both the
  picker and the `:emoji:` completion can find newer emoji such as 🪎; the
  base dataset is untouched and the supplement's versions are capped at 15 so
  emoji-mart's own version filter doesn't hide them. `desktop/1040`,
  `desktop/1041`

- **Fork shortcuts in the keyboard-shortcuts cheat sheet** — lists the
  in-app translation editor (`Ctrl/Cmd+Shift+L`, `web-app`'s `runtime.ts`) and
  the Diagnostics panel (`Ctrl/Cmd+Shift+D`, `diagnostics.ts`) in the
  shortcuts dialog so they're discoverable. Two entries in `getKeybindings`.
  `desktop/1030`

- **Estimated time-to-read on the unread badge (experimental)** — the chat
  list can show roughly how long a chat's unread messages take to read
  ("~4 min") next to the unread counter: word count at 200 wpm plus a flat
  cost per media message, voice messages by their duration. Only a capped
  window of the newest messages is fetched (scaled up and shown as "10+ min"
  beyond it), cached per chat on the fresh-message counter. Off by default,
  Settings → Experimental → Chats. `desktop/1031`

- **Tracking-parameter removal from links** — known trackers (`utm_*`,
  `fbclid`/`gclid` click ids, YouTube `si=`, Instagram `igsh=`, X `s=`/`t=`,
  Spotify `si=`, Amazon affiliate refs) are stripped from an allowlist, never
  "all query params". Two automatic intervention points: clicked links are
  cleaned silently before opening, and pasting a link with tracking rewrites
  the draft and shows an undoable "Tracking removed from link" chip in the
  composer (same slot as the link-preview ghost). One switch in Settings →
  Chats and Media, on by default. `desktop/1033`

- **Invite links render as cards** — an `https://i.delta.chat/#…` invite link
  in a message becomes a compact card (letter avatar, "Group/Channel/Contact
  invitation" label, decoded name, View button) instead of the raw fingerprint
  URL. The name is parsed from the URL fragment alone — deliberately not via
  core's `checkQr`, which would create a hidden contact as a side effect —
  so it is sender-controlled and cosmetic; clicking still opens the usual
  join/chat confirmation dialog, and unparseable fragments fall back to a
  plain link. `desktop/1037`

- **Unread-only filter in the chat list** — a filter toggle next to the chat
  list search shows only chats with unread messages, via core's `is:unread`
  chatlist query (also composed with typed search text). The toggle filters
  the plain list without switching into search-results mode, with an
  "Unread: N chats" heading (mirroring search-in-chat) as a reminder that the
  filter is active; the archive view is unaffected. `desktop/1038`

- **Requests link in the chat list** — contact requests (including groups a
  non-contact keeps cloning and adding you to) no longer get their own rows
  in the chat list. A "Requests" entry at the top, styled like the archive
  link and carrying the number of waiting requests, opens them in their own
  view (which says so once it is empty); group requests also stop raising
  notifications. Archived requests
  stay in the archive. Core gains a `DC_GCL_NO_REQUESTS` chatlist flag
  (which also keeps requests out of a bare `is:unread` filter), the
  `DC_CHAT_ID_REQUESTS_LINK` pseudo chat and an `is:request` chatlist query.
  `core/1025`, `desktop/1066`

- **Resizable chat-list sidebar** — a drag handle between the chat list and
  the chat view sets an explicit sidebar width (clamped so both panes stay
  usable), persisted per device in localStorage. Double-click resets to the
  default 3:8 split; the handle is a keyboard-operable separator
  (ArrowLeft/ArrowRight, RTL-aware) and is absent in the single-pane
  small-screen layout. `desktop/1039`

- **Rich download-on-demand placeholders** — large attachments in encrypted
  chats arrive as a placeholder before the real message; upstream shows a plain
  "text [Image – 228 KiB] - Download" line. The pre-message metadata now carries
  the real MIME type and a small blurred thumbnail preview, and the placeholder
  renders as a styled per-type card (image/video/audio/file/webxdc) with the
  attachment size, the live download percentage, and a big download button.
  Videos get a preview too: core can't decode frames (its wasm has no DOM), so
  the sender grabs one with `<video>` + canvas when the video is attached and
  drops it in the `<blob>-preview.jpg` sidecar that core's housekeeping already
  keeps alive — the same slot the mobile clients use, so no new param and no
  storage of its own. The video card labels itself "Video · 0:23" rather than
  showing a play glyph, which would offer a click that cannot do anything until
  the attachment is downloaded. The audio card has the voice player's shape
  (waveform row on top, time and size below), so a placeholder no longer
  reflows into a different shape the moment the download finishes. `core/1016`,
  `desktop/1043`, `desktop/1044`, `desktop/1053`

- **Length and size of the media we send** — core measures images itself, but it
  has no audio or video decoder, so nothing ever set `Param::Duration` on an
  outgoing message and no message we sent carried a `Chat-Duration` header: our
  own placeholders (above) rendered "–:––" for our own voice messages, and so
  did every other client. `MessageData` grew optional `width`/`height`/
  `duration`, and the send path fills them in from a `<video>` element, which
  reads audio files just as well. It hangs off `sendMessage` rather than off the
  draft because the composer does not send its draft — it rebuilds a fresh
  `MessageData` from the draft state, so anything stored on the draft would be
  dropped. `core/1018`, `desktop/1044`

- **The all-media gallery says which chat an app came from** — the Apps tab of
  "All Media" mixes webxdc apps from every chat, and nothing in a row said
  where an app came from; the only way to find out was the context menu's
  "Show in chat". Each row now carries its chat twice: the chat avatar badged
  onto the corner of the app icon (the same construction the chat list uses
  for message search results), and the chat name ahead of the app's own
  summary. Only in the global gallery — per-chat galleries would just repeat
  the chat you are already in. `desktop/1049`

- **"Copy Text" for a multi-message selection** — selecting a second message
  collapsed the context menu to Forward and Delete. It now also copies the
  selected bodies, one per line, in display order, from the menu or with
  Ctrl/Cmd + C (which stands aside when there is a DOM text selection, so the
  browser's own copy still wins). `selectedItems` is a `Set` in click order,
  so the message list's chronological ids moved onto
  `MessageMultiselectContext` and both paths filter those — which also stops a
  bottom-up Ctrl + click selection from being forwarded and deleted in reverse.
  Text-less messages (stickers, bare attachments) drop out instead of becoming
  `[photo.jpg]` lines; that is transcript formatting, and Export Chat already
  writes transcripts. The web-specific part: a Shift + click range spans
  messages the list never loaded, so the text needs a `getMessages` round-trip,
  and awaiting it first would lose transient activation and make WebKit reject
  the clipboard write — `writeClipboardText()` therefore also takes a
  `Promise<string>`, which the browser targets hand straight to `ClipboardItem`.
  `desktop/1052`
- **Reply threads, Telegram-style** (opt-in: Settings → Experimental →
  Chats → "Reply threads") — a message that has replies shows a
  reply-arrow badge with the number of all replies below it before its
  timestamp, and a reply without replies of its own a count-less thread
  icon; clicking either switches the message list into thread mode, which
  shows only that reply chain (root plus nested replies, any depth and
  branching), landing on the message you came from. It is the real message
  list, so the composer, drafts, reactions and live updates all keep working,
  and it's full-screen on small screens. The navbar shows the chat and the
  first line of the thread, a toggle between a chronological list and a
  comment-style tree layout, and a button back to the chat. Sending in thread
  mode needs a quote of a thread message (a bar offers "Reply to latest"), so
  the reply stays in the thread; "Show in chat" in a bubble's menu, or
  jumping to a message outside the thread, leaves it.
  Core gains `get_message_reply_counts` (batched: all replies below each
  given message, nested ones included) and `get_message_reply_thread` (the
  thread's root plus every reply below it, each with its parent, so the UI
  can show a list or a tree). All queries share one SQL reply link, so counts
  and threads can't disagree, and walk up and down with recursive queries on
  the Message-ID indexes — no hop cap. "Reply" here deliberately means a
  quote-reply that is not forwarded — core sets `In-Reply-To` on *every*
  outgoing message for email threading, so matching the raw header would fuse
  consecutive messages into one giant thread — and threads stay within one
  chat, which keeps "reply privately" answers out. The header is matched in
  both stored forms (`<mid>` for incoming, bare mid for outgoing messages).
  The `mime_in_reply_to` index (`slothfulchat_msgs_index_in_reply_to`) is
  created with `IF NOT EXISTS` after the numbered migrations rather than as a
  numbered migration, so the fork never claims a version number upstream will
  use next. `core/1026`, `desktop/1067`

## Bugfixes

Fixes for behavior that is broken upstream (some of it only in a browser) or
in our own features. The upstream ones are the 0001–0999 patches; fixes that
need fork code (webimap, chunked downloads, the wasm port) are in 1000 and up.

- A download-on-demand message whose large part is gone from the server (a
  chatmail relay deletes messages after a while) spun forever instead of
  failing. Core decides a failure is final by `available_post_msgs`, but that
  flag is dropped every cycle for any message whose pre-message has arrived —
  i.e. every message you can tap — so every error meant "wait", and the stale
  `imap` row sent each cycle back to the relay that had already expunged it.
  Now the relay's answer is the proof: when the probe — on every server,
  partial FETCH or not — finds the UID missing or `\Deleted`, that relay's row
  is forgotten; if another relay still holds the message it is downloaded from
  there right away, and if none does the message is set to `Failure`, which
  puts the retry button back. A message no relay has a location for waits ten
  minutes from its arrival (the sender may still be uploading) and then fails
  too, so a retry can never spin forever; webimap transports, which never
  serve the download queue, run the same check every round. The failure
  label says what to do: a message that arrived within the hour "may still be
  arriving", an older one is "not found on your relay — ask the sender to send
  it again" (`desktop/1057`). An empty probe only counts from a session that
  still answers a tagged NOOP, so a dropped connection retries instead of
  forgetting the location. And a fetch that
  ends without delivering the message (rejected, trashed, no body) now fails
  it instead of leaving it `InProgress`; only an in-progress download is ever
  set to `Failure`. `core/1024`
- Camera selection in the QR reader did nothing on multi-camera Android
  Chromium devices, and the camera menu was blank before permissions were
  granted; stale stored camera ids no longer show the error screen.
  `desktop/0003`
- Dialogs no longer close when a drag that started inside them (e.g.
  selecting text in an input) is released over the backdrop — an outside
  click only closes a dialog when the press also started on the backdrop.
  `desktop/0005`
- Cancelling account creation crashed the welcome screen: a link component
  resolved the (now unselected) account at render time instead of click time.
  `desktop/0001`
- Fast double-clicks on the "add account" button created duplicate accounts
  (account creation isn't instant in the wasm core); creation is now
  coalesced and the button shows a spinner. `desktop/0004`
- Search fields gave no visual indication of focus; they now use the app's
  standard focus outline. `desktop/0002`
- The drag image when reordering profiles in the sidebar included the white
  active/hover indicator bar; its color is blanked for the duration of the
  dragstart snapshot. `desktop/0008`
- webimap: a message that 404s on fetch/delete is treated as already-consumed
  instead of putting the poll loop into an error backoff. `core/1010`
- Webxdc last-used-app icons in the chat title bar are app-supplied, untrusted
  images; a transparent one could blend into the navbar and pass for a native
  control. They now render on an opaque white tile, and their hit target
  stays icon-sized. `desktop/0007`
- Right-clicking a chat in the chat list, or the webxdc app icons in the chat
  header, showed the browser's own context menu on top of the app's: the
  chat-list handler awaited `getFullChatById` before calling `preventDefault`
  (too late — the browser has already acted), and the app-icon handler never
  called it at all. Both now cancel synchronously in the handler that owns the
  menu. Deliberately per-site, not app-wide: where the app has no menu of its
  own — selected text, editable fields, images, links — the native menu is the
  useful one, and those are exactly the four cases Electron shows. Covered,
  both halves, by `scripts/test-context-menu-e2e.mjs`. `desktop/0006`
- Long-press context menus were unreachable on phones, for stacked reasons.
  On Android, the account sidebar's `draggable` (the desktop reorder gesture)
  made Blink spend the long press starting a drag no finger can complete
  instead of firing `contextmenu` — the same combination broke gallery items
  and message attachments; `draggable` is now off on coarse pointers. On iOS,
  the press also selected the text under the finger (Safari only honors
  `user-select` prefixed, so `-webkit-user-select` and
  `-webkit-touch-callout` now sit beside the app-wide unprefixed rule), and
  Safari fires no `contextmenu` event for touch presses at all
  (mdn/browser-compat-data#6376), so every long-press menu — chat list,
  messages, gallery, sidebar — was dead there; a document-level fallback
  synthesizes the event after a 700 ms resting press. Per-press feature
  detection, no user-agent sniffing: Blink's own ~500 ms event cancels the
  fallback; editable text is left alone, and so is explicitly selectable text
  (on phones message bubbles are not selectable, so a long press anywhere on
  a message opens its menu; see `desktop/1060`); the synthesized menu's
  release click is swallowed so it cannot close the menu it just opened.
  `desktop/1054`
- Receiving a message from a contact left that contact's 1:1 chatlist item
  stale: becoming "recently seen" updates the item's indicator, but the event
  that tells the UI to re-render it was only emitted for the reverse
  (un-seen) transition. A message arriving in a shared group therefore never
  refreshed the sender's 1:1 item; the into-seen transition now emits the
  chatlist-item event too, mirroring the un-seen path. `core/0001`
- Switching the UI language left already-rendered text stale until a reload:
  `setStockStrings` updated the shared core stock strings but emitted no
  events, so cached chatlist message summaries, the self/device contact
  names and the connectivity view kept the old language. A new
  `stock_str::emit_events_for_updated_stock_strings()` is now called once
  for the selected account after the strings change, emitting
  `ChatlistItemChanged`, `ContactsChanged` (SELF and DEVICE) and
  `ConnectivityChanged` so the UI refetches automatically. Backport of the
  closed chatmail/core#7719 by Simon Laux / deltachat-desktop#5403 (the
  upstream import hunk was de-duplicated and the call site adapted to the
  pinned core). `core/0002`
- The profile-deletion screen showed "?" instead of the account's storage
  size: `get_account_file_size` sized the database with `std::fs`
  (`get_dbfile().metadata()`) and the blobdir with `walkdir`, both unsupported
  on wasm (the database is a sqlite-VFS file with no real path), so the RPC
  errored. A new `storage_usage::get_account_size` sizes the database
  logically (`page_size * page_count`) and sums the blobdir via `tokio::fs`;
  the RPC uses it on wasm, native path unchanged. `core/1014`
- Marking the archived-chats list as noticed didn't refresh its chatlist item
  (unread badge) until something else re-rendered it, and marking a single
  chat noticed while archived double-emitted the archived-list event.
  `on_archived_chats_maybe_noticed` now also emits `ChatlistItemChanged`, and
  `marknoticed_chat` skips the redundant call for the archived-link itself.
  Backport of upstream chatmail/core#7721. `core/0003`
- Setup-contact secure-join left the new 1:1 chat's composer stuck showing
  "can't send" after the handshake finished: `can_send` flipped in the
  database but no `ChatModified` event told the UI to re-check it (broadcast
  joins already worked, since a broadcast's `can_send` doesn't depend on the
  handshake). Backport of upstream chatmail/core#7735. `core/0004`, `core/0005`
- The context menu's copy entry was gated on `text !== ''`, but the caller
  passes `text || undefined`, so the guard was true for every message and a
  caption-less image always offered a "Copy Text" that copied nothing. It
  now shows only when there is something to copy: a live selection, a
  clicked email, or the message's caption (on a not-yet-downloaded
  placeholder the "[Image – size]" tag doesn't count) — so "Copy Selection"
  still works on a caption-less image when the selection is elsewhere in the
  bubble, e.g. a quoted message's text. `desktop/1056`
- Notification batching: flushing one account's queue cleared every
  account's queue, so notifications for another account that arrived in the
  same window were lost; and the grouped "N new messages" notification counted
  messages from muted chats, which were only filtered out of the ungrouped
  path. `desktop/0009`
- `mailto:` links without an address (`mailto:?body=…`, how bots such as
  StickersBot offer commands in their HTML messages) failed with "QR code
  could not be decoded": processQr asked core's `checkQr`, which only parses
  a mailto: with an address, before checking for mailto: at all. They now go
  to the mailto handler first, which asks which chat to draft the body in.
  When the link is in an HTML message, the viewer's relay also passes the
  message id and the body is drafted straight into that message's chat (the
  user still sends it). `desktop/0010`, `desktop/1074`

## UI & mobile polish

- Big dialogs (settings, about, profiles, media view, new-chat, QR scanner)
  and the settings sub-pages (chats & media, notifications, appearance,
  advanced, connectivity, profile editor) go edge-to-edge on phone-sized
  viewports, and the QR camera view fills the available height; small pickers
  and alerts stay popups. Keyed on each dialog's `data-testid` rather than a
  prop threaded through `<Dialog>`/`<DialogWithHeader>`, so opting one in is a
  one-line `dataTestid`. `desktop/1009`
- Profiles can be reordered with a finger: no browser starts its drag-and-drop
  from a touch, so the sidebar drives the gesture itself. A press arms a
  reorder after 250 ms — before the browser's ~500 ms long press — and only
  movement after that takes it over from the list scroller; moving earlier
  stays a scroll, resting still opens the context menu. Mouse reordering keeps
  using the browser's drag and drop; both end in one pure `reorderedAccounts()`
  covered by `scripts/test-account-reorder-touch.mjs`. `desktop/1054`
- The QR reader defaults to the rear camera — you scan someone else's code,
  not your own face. `desktop/1006`
- The connectivity view shows a loading state instead of a blank iframe while
  the core is busy, and displays the WS bridge address with an edit button.
  `desktop/1001`
- About dialog links are restyled as settings-style buttons, including
  entries for the source repo and the bundled changelog viewer.
  `desktop/1000`
- Prompt dialogs with a single text input (profile display name, contact
  name, account tag) confirm on Enter like a native `prompt()` would.
  `desktop/1015`
- The chat title-bar icon buttons (apps, map, three-dot menu) had a cramped
  20×20 px hit box in a 50 px-tall navbar with an unclickable 12 px gap
  between them; each button's click target now fills that vertical dead space
  and the gap. Compensating negative margins keep the icons and navbar height
  pixel-for-pixel unchanged. `desktop/1027`

- On wide screens (≥800px) Settings opens as a single two-pane dialog —
  navigation sidebar on the left, the selected section on the right, like
  Discord or macOS System Settings — instead of stacked dialogs; narrow
  viewports keep the stacked flow. `desktop/1034`
- Experimental features moved out of Advanced into their own settings
  section, grouped under Composer / Chats / System sub-headings.
  `desktop/1035`
- Settings that only exist in this fork are marked with a small sloth
  badge (tooltip explains it's not an upstream Delta Chat setting).
  `desktop/1036`
- Long bios and group/channel descriptions (a bot listing every command in
  its bio) are clamped to 8 lines in the profile and group dialogs, with the
  same Show more/less link as long message text. The link shows when the text
  actually overflows, measured rather than counted, so a long paragraph
  without line breaks gets it too. Checked by
  `scripts/shot-profile-description.mjs`. `desktop/1064`

## Different decisions than upstream

- **Reactions inside the message menu** — right-click, long press, Enter on
  a focused message or its "…" button open one menu with the reactions row
  floating above it, like Signal and Telegram. The "React" item and the
  hover icons are gone; "…" is hidden until it gets keyboard focus. On
  phones a long press anywhere on a message opens the menu, so message
  text can't be selected there (iOS would otherwise take the press for a
  text selection); "Copy Text" copies it. `desktop/1060`
- **Click a reaction to join it, no separate Reactions dialog** — clicking a
  reaction pill under a message reacts with that emoji, or takes it back when
  it's yours (upstream opens a who-reacted dialog). That list now sits at the
  end of Message Info instead, next to read receipts; the "+N" pill opens it.
  `desktop/1068`
- **Branding** — the app calls itself SlothfulChat and uses its own icon in
  the About dialog and welcome screen, with explicit "experimental fork, not
  affiliated with Delta Chat" notices and a source-code link. Only
  self-referential "Delta Chat" strings are renamed (in every locale, via the
  translation-conversion step); credits, delta.chat links, and donation
  strings keep the Delta Chat name. `desktop/1000`, `desktop/1002`,
  `desktop/1008`
- **Imprint links** on the About dialog and welcome screen — a hosted web app
  needs a legal-notice page. `desktop/1000`, `desktop/1002`
- **Device chat** — core's welcome image is Delta Chat branding, so it is
  dropped until we have our own (the `core-welcome-image` label is untouched,
  so adding one later is the same code with a different file). After core's
  welcome message the app adds one of its own: what the fork does differently,
  that everything lives in this browser and should be backed up (unencrypted),
  that it's a prototyping ground, and where to report bugs / self-host.
  Each release then adds one "what's new" message from a table in
  `deviceMessages.ts` — for most users the only release note they will ever
  read, so RELEASING.md requires a human to approve the text. It is a table
  rather than a patch per release so later releases amend one patch instead
  of growing the stack; the `changelog-version-<v>` label makes core drop
  repeats. Upstream's own `changelog-version-2.3.0` entry is dropped with it:
  it announces what Delta Chat 2.0 brought over 1.x, and no SlothfulChat
  release predates that. `core/1020`, `desktop/1051`, `desktop/1055`
- **Hidden upstream UI that can't work in this build** — proxy settings
  (unimplemented on wasm), the second-device / multi-device backup
  transfer flow (iroh doesn't run in browsers yet), and the experimental
  "Enable Webxdc Devtools" switch (it only toggles Electron's DevTools on a
  webxdc iframe — a browser's built-in dev tools can't be gated by the app,
  and they inspect webxdc frames anyway). `desktop/1000`,
  `desktop/1021`; the second-device entry points are hidden by
  `packages/web-app/static/overrides.css`, not a patch
- **Long message text is stored in full** — core truncates message text to
  38 lines × 100 chars when writing `msgs.txt`, stashing the full body in
  `mime_headers` so a UI can re-offer it as an HTML message; that stores
  every long body twice and leaves it uneditable ("Cannot edit HTML
  messages"). We drop the truncation from both write paths and clamp the
  text visually instead — CSS line-clamp plus a Show more/less toggle — so
  copy, in-page search and link parsing all see the whole body. The previews
  that used to lean on the write-time bound (summaries, quotes, chatlist
  items, notifications, search hits) now bound themselves. The schema is
  unchanged and rows written by official core are never rewritten, so
  messages already in a database keep their truncated text and still open in
  the HTML viewer. `core/1017`, `desktop/1050`
- **Logging** — core Info/Warning/Error events are printed once instead of
  twice: `packages/core-wasm` no longer installs a `log`→console bridge, and
  the fork runtime prints the events itself on release builds (upstream's own
  event logger runs in devmode only, so neither build double-prints). The Log
  dialog points to the browser dev console instead of fetching a `/log` route
  this build never serves. `desktop/1011`

## Missing / descoped (compared to upstream Delta Chat)

Deliberate omissions — postponed, not rejected. [DESCOPED.md](DESCOPED.md) has
the full table with what re-enabling each one would take.

- **The webxdc maps integration** — webxdc apps run, realtime channels
  included (see "New features"), but maps.xdc needs core's HTTP for its
  tiles, which is stubbed; maps will be done differently anyway.
- **Second-device / multi-device backup transfer** — the UI is hidden
  (`packages/web-app/static/overrides.css`) because it *cannot* work here: browser iroh is relay-only
  with no LAN connectivity, and Delta Chat's backup transfer is
  LAN-restricted by design. File-based backup export/import covers moving an
  account meanwhile.
- **Maps / location streaming** — no map UI ships (it's a webxdc upstream).
  When it lands, the plan is to adopt ArcaneChat's per-message POI location
  API so a shared pin is tappable (issue #36).
- **Database encryption (sqlcipher)** — doesn't build for wasm32; OPFS
  storage is origin-sandboxed by the browser instead.

Like ArcaneChat, this fork experiments a few steps ahead of upstream Delta
Chat while staying protocol-compatible with it; where ArcaneChat (or a
closed upstream PR) already designed something well, planned features borrow
that shape — e.g. the map POI API (#36) and per-account disabling modeled on
chatmail/core#5314 (#37).

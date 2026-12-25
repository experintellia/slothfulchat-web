// Benchmark: where does the time go when a large backup .tar is imported in
// the browser? Measures only — nothing here changes behaviour.
//
// Drives packages/core-wasm directly (page + worker, OPFS persistence ON, no
// network, no web-app): add_account, then import_backup of a synthetic tar fed
// in exactly as runtime.ts's stageFile() does it — a disk-backed File ->
// arrayBuffer() on the main thread -> fsWrite('/tmp/<uuid>/backup.tar') ->
// import_backup(accountId, path, null) -> fsFlush(since) -> fsRemove(staged).
//
// Needs a built package: wasm-dist/ (build:wasm:ci) and dist/ (build), and
// preferably wasm-dist/fresh_account.db.gz (gen-template) for the database.
//
//   node scripts/bench-backup-import.mjs --smoke
//   node scripts/bench-backup-import.mjs --shape mixed --runs 3 --out bench.json
//   node scripts/bench-backup-import.mjs --shape many-small --size-mb 300
//
// Flags:
//   --shape many-small|mixed|few-large   blob mix, default mixed
//        many-small  50 KB blobs (3072 at 150 MB)
//        mixed       ~60% of bytes in 100-300 KB "images", ~40% in 5-20 MB "videos"
//        few-large   10 MB blobs (15 at 150 MB)
//   --size-mb N      blob payload in the tar, default 150 (the db comes on top)
//   --db-mb N        pad the database to about N MB, default 8 (0 = bare template)
//   --smoke          shorthand for --size-mb 8 --db-mb 1
//   --runs N         repeat with a fresh browser profile each time, default 1
//   --out FILE       write the full result as JSON
//   --flush-after-stage   await fsFlush() between staging and import, timed
//                    separately. Isolates what mirroring the staged archive to
//                    OPFS costs; the app does NOT do this (see "staging" below).
//   --coi            serve with COOP/COEP so measureUserAgentSpecificMemory()
//                    works (it covers the worker; performance.memory does not)
//   --work-dir DIR   where the tar and the browser profiles go, default the OS
//                    temp dir. OPFS lives in the profile, so THIS DISK is what
//                    the OPFS write numbers are measured against — a tmpfs
//                    here means RAM-speed "disk".
//   --pkg DIR        a built core-wasm to serve instead of packages/core-wasm (a
//                    copy holding dist/ and wasm-dist/), to A/B two builds
//   --seed N         PRNG seed for sizes, names and content, default 1
//   --headed         show the browser
//   --timeout-min N  watchdog for the whole invocation, default 20
//   CHROMIUM_BIN=/path/to/chrome overrides the browser binary, as elsewhere.
//
// What a run records (all times in ms; the JSON has every raw timestamp
// relative to the moment arrayBuffer() was called):
//   arrayBuffer      main-thread file.arrayBuffer()
//   fsWritePost      the synchronous part of fsWrite = postMessage's structured
//                    clone of the whole archive, on the main thread
//   fsWrite          the full round trip (clone + worker dc.fs_write + reply)
//   import           the import_backup RPC, send to response
//   ImexProgress     every event with the time the PAGE received it; from them
//                    first event, 850 (blobs unpacked + db swapped into
//                    sqlite), each step above 850 (OPFS drain), 999 and 1000
//   finalFlush       fsFlush(since) after the RPC, as the app does: ms + failed
//   removeStaged     fsRemove(staged tar) + a flush, i.e. dropping the archive
//                    from the memfs and from OPFS if it got mirrored
//   console          every line starting with "[bench]" or "opfs" verbatim
//                    (instrumentation lines from the Rust shim land here), and
//                    whether "flush_pending timed out" (the 30 s cap) appeared
//   memory           summed RSS of the browser's processes, baseline and peak
//                    (Linux; the only one that sees the worker's wasm memory),
//                    performance.memory at each phase (page heap only), and
//                    measureUserAgentSpecificMemory() with --coi
//   opfs             a walk of the OPFS mirror (memfs/) counting files/bytes
//                    under /tmp (the staged archive) and under the blobdir,
//                    after the import, after the staged file is removed, and
//                    after a reload; plus navigator.storage.estimate()
//   sanity           account present, every blob exists in the memfs, a sample
//                    of them re-read and SHA-256 compared — once after the
//                    import and again after page.reload() on the same profile,
//                    where the memfs was rebuilt from OPFS alone (durability)
//
// Caveats that matter when reading the numbers:
//  - Event timestamps are page-side. Events travel as replies to
//    get_next_event_batch on the same single-threaded worker, so an event is
//    only seen once the worker yields to its message loop; a burst of events
//    with one timestamp means the worker did not yield in between. That is
//    itself a finding. Console lines come over CDP and are stamped in node on
//    arrival, which does not wait for the worker to yield.
//  - Staging: the app sends import_backup as soon as the user confirms, with
//    the staged archive possibly still queued for OPFS. This script sends it
//    immediately (worst case: the whole archive is at the head of the
//    flusher's FIFO). --flush-after-stage gives the other extreme.
//  - The synthetic database is a fresh, unconfigured account (plus an inert
//    padding table): no message row references any blob. That is fine for
//    this path: the import itself never runs housekeeping (only export does,
//    and the scheduler's periodic run needs IO started), so nothing deletes
//    the unreferenced blobs. A later housekeeping WOULD treat them as unused
//    (it spares files younger than an hour), so do not start IO on these
//    accounts and expect the blobs to stay.
//  - The profile is a real on-disk one (launchPersistentContext), not an
//    incognito context, whose OPFS is memory-backed.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { closeSync, existsSync, openSync, readdirSync, readFileSync, writeSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { cpus, tmpdir } from 'node:os'
import { extname, join, normalize, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { gunzipSync } from 'node:zlib'
import { chromium } from 'playwright'

const KB = 1024
const MB = KB * KB
// Confirmed in vendor/core/src/imex.rs (DBFILE_BACKUP_NAME, BLOBS_BACKUP_NAME).
// Nothing else is required: a missing `backup_version` config reads as 2,
// which is <= DCBACKUP_VERSION, and the passphrase must be empty on wasm.
const DB_NAME = 'dc_database_backup.sqlite'
const BLOBS_DIR = 'blobs_backup'
const SHAPES = ['many-small', 'mixed', 'few-large']

const { values: flags } = parseArgs({
  options: {
    shape: { type: 'string', default: 'mixed' },
    'size-mb': { type: 'string' },
    'db-mb': { type: 'string' },
    smoke: { type: 'boolean', default: false },
    runs: { type: 'string', default: '1' },
    out: { type: 'string' },
    'flush-after-stage': { type: 'boolean', default: false },
    coi: { type: 'boolean', default: false },
    'work-dir': { type: 'string', default: tmpdir() },
    seed: { type: 'string', default: '1' },
    headed: { type: 'boolean', default: false },
    'timeout-min': { type: 'string', default: '20' },
    pkg: { type: 'string' },
  },
})
const num = (name, fallback) => {
  const n = Number(flags[name] ?? fallback)
  if (!Number.isFinite(n) || n < 0) throw new Error(`--${name}: not a number: ${flags[name]}`)
  return n
}
if (!SHAPES.includes(flags.shape)) throw new Error(`--shape must be one of ${SHAPES.join(', ')}`)
const sizeMb = num('size-mb', flags.smoke ? 8 : 150)
const dbMb = num('db-mb', flags.smoke ? 1 : 8)
const runs = Math.max(1, num('runs'))
const seed = num('seed')

const pkg = flags.pkg ? resolve(flags.pkg) : fileURLToPath(new URL('../packages/core-wasm', import.meta.url))
for (const f of ['dist/index.js', 'dist/worker.js', 'wasm-dist/deltachat_wasm.js'])
  if (!existsSync(join(pkg, f)))
    throw new Error(`packages/core-wasm/${f} is missing — build the package first (AGENTS.md, "Building core-wasm")`)

const watchdog = setTimeout(() => {
  console.error(`FAIL: watchdog (${flags['timeout-min']} min) — the benchmark hung`)
  process.exit(1)
}, num('timeout-min') * 60_000)

// ---------------------------------------------------------------- the page --
// Served from this string so the benchmark stays one file. Boots the core the
// way packages/core-wasm/example/index.html does, with persistence on.
const PAGE = `<!doctype html><meta charset="utf-8"><title>backup import bench</title>
<input type="file" id="file">
<script type="module">
import { startCore } from '/dist/index.js'

// epoch ms, comparable with node's Date.now() (console lines are stamped there)
const now = () => performance.timeOrigin + performance.now()
const mem = () =>
  performance.memory
    ? { usedJSHeapSize: performance.memory.usedJSHeapSize, totalJSHeapSize: performance.memory.totalJSHeapSize }
    : null
const estimate = async () => {
  const { usage, quota } = await navigator.storage.estimate()
  return { usage, quota }
}
// Covers the worker's JS heap (not its wasm memory), unlike performance.memory, but only
// exists cross-origin isolated (--coi) and may wait for a GC before answering.
const uaMemory = () =>
  performance.measureUserAgentSpecificMemory
    ? Promise.race([
        performance.measureUserAgentSpecificMemory().then(r => ({
          bytes: r.bytes,
          breakdown: r.breakdown
            .filter(b => b.bytes)
            .map(b => ({ bytes: b.bytes, types: b.types, scopes: b.attribution.map(a => a.scope) })),
        })),
        new Promise(r => setTimeout(() => r({ error: 'no answer within 30 s' }), 30_000)),
      ]).catch(e => ({ error: String(e) }))
    : null

const core = startCore({ persist: true })
const rpc = core.dc.rpc
// the worker's fatal-* messages (OPFS locked, init error, panic) — without
// this a dead worker is an await that never settles
const fatal = new Promise((_, reject) =>
  core.worker.addEventListener('message', e => {
    const type = typeof e.data === 'string' ? '' : String(e.data?.type ?? '')
    if (type.startsWith('fatal-')) reject(new Error(type + ': ' + (e.data.message ?? '')))
  })
)
fatal.catch(() => {})
const alive = p => Promise.race([p, fatal])

// File/byte counts of the OPFS mirror of the memfs, read from the main thread.
// Only called at quiescent points (after a flush). accounts.toml{,.bak} are
// held open by the worker and may refuse getFile(); they count as unreadable.
async function opfsUsage() {
  const zero = () => ({ files: 0, bytes: 0 })
  const out = { tmp: zero(), blobs: zero(), other: zero(), unreadable: 0 }
  const walk = async (dir, path) => {
    for await (const [name, handle] of dir.entries()) {
      const p = path + '/' + name
      if (handle.kind === 'directory') {
        await walk(handle, p)
        continue
      }
      const bucket = out[p.startsWith('/tmp/') ? 'tmp' : p.includes('-blobs/') ? 'blobs' : 'other']
      try {
        bucket.bytes += (await handle.getFile()).size
        bucket.files++
      } catch {
        out.unreadable++
      }
    }
  }
  try {
    const root = await navigator.storage.getDirectory()
    await walk(await root.getDirectoryHandle('memfs'), '')
  } catch (e) {
    out.error = String(e)
  }
  return out
}

// Every blob must exist in the memfs; the sampled ones are read back whole.
async function checkBlobs(blobdir, blobs, sample) {
  const problems = []
  let present = 0
  for (const b of blobs) {
    if (await alive(core.fsExists(blobdir + '/' + b.name))) present++
    else if (problems.length < 20) problems.push(b.name + ': missing')
  }
  for (const i of sample) {
    const b = blobs[i]
    try {
      const data = await alive(core.fsRead(blobdir + '/' + b.name))
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data))
      const hex = [...digest].map(x => x.toString(16).padStart(2, '0')).join('')
      if (data.length !== b.size || hex !== b.sha256)
        problems.push(b.name + ': content differs (' + data.length + ' bytes, expected ' + b.size + ')')
    } catch (e) {
      problems.push(b.name + ': ' + e)
    }
  }
  return { expected: blobs.length, present, hashed: sample.length, problems }
}

async function sanity(accountId, blobs, sample) {
  const ids = await alive(rpc.getAllAccountIds())
  const accountPresent = ids.includes(accountId)
  const blobdir = accountPresent ? await alive(rpc.getBlobDir(accountId)) : null
  return {
    accountIds: ids,
    accountPresent,
    accountKind: accountPresent ? (await alive(rpc.getAccountInfo(accountId))).kind : null,
    blobdir,
    blobs: blobdir ? await checkBlobs(blobdir, blobs, sample) : null,
    opfs: await opfsUsage(),
    storage: await estimate(),
  }
}

// Mirrors runtime.ts stageFile(): the buffer is a temporary there too, so it
// must not stay referenced from this frame for the rest of the run.
async function stage(file, path) {
  const t = { arrayBufferStart: now() }
  const bytes = new Uint8Array(await file.arrayBuffer())
  t.arrayBufferEnd = now()
  const written = core.fsWrite(path, bytes) // runs synchronously up to postMessage
  t.fsWritePosted = now()
  await alive(written)
  t.fsWriteEnd = now()
  return t
}

window.ready = alive(rpc.getSystemInfo()).then(info => ({
  bootMs: performance.now(), // since navigation start: wasm load + OPFS hydration
  coreVersion: info.deltachat_core_version,
  crossOriginIsolated: self.crossOriginIsolated,
}))

window.bench = {
  sanity,
  async run({ flushAfterStage, blobs, sample }) {
    const file = document.getElementById('file').files[0]
    const events = []
    core.dc.on('ImexProgress', (accountId, ev) => events.push([now(), ev.progress, accountId]))
    const accountId = await alive(rpc.addAccount())
    const memory = { start: mem() }
    const storageStart = await estimate()

    const path = '/tmp/' + crypto.randomUUID() + '/' + file.name
    const t = await stage(file, path)
    memory.staged = mem()

    let stageFlushFailed = null
    if (flushAfterStage) {
      stageFlushFailed = await alive(core.fsFlush())
      t.stageFlushEnd = now()
    }

    // baseline before the import, as the app takes it (runtime.ts)
    const since = await alive(core.fsFailed())
    let importError = null
    t.importStart = now()
    try {
      await alive(rpc.importBackup(accountId, path, null))
    } catch (e) {
      importError = String(e?.message ?? e)
    }
    t.importEnd = now()
    memory.imported = mem()
    const flushFailed = await alive(core.fsFlush(since))
    t.finalFlushEnd = now()
    memory.uaAfterImport = await uaMemory()

    const opfsAfterImport = await opfsUsage()
    const storageAfterImport = await estimate()

    // the app drops the staged archive once the RPC has answered
    t.removeStart = now()
    await alive(core.fsRemove(path))
    const removeFlushFailed = await alive(core.fsFlush())
    t.removeEnd = now()
    memory.end = mem()

    return {
      accountId,
      fileBytes: file.size,
      t,
      events,
      importError,
      flushFailed,
      stageFlushFailed,
      removeFlushFailed,
      memory,
      storageStart,
      storageAfterImport,
      opfsAfterImport,
      afterImport: await sanity(accountId, blobs, sample),
    }
  },
}
</script>`

// -------------------------------------------------------------- the server --
const types = { '.html': 'text/html', '.js': 'text/javascript', '.wasm': 'application/wasm', '.json': 'application/json' }
const server = createServer(async (req, res) => {
  try {
    if (flags.coi) {
      res.setHeader('cross-origin-opener-policy', 'same-origin')
      res.setHeader('cross-origin-embedder-policy', 'require-corp')
    }
    const urlPath = decodeURIComponent(new URL(req.url, 'http://localhost').pathname)
    if (urlPath === '/bench.html' || urlPath === '/blank.html') {
      res.setHeader('content-type', 'text/html')
      return res.end(urlPath === '/bench.html' ? PAGE : '<!doctype html><title>blank</title>')
    }
    const path = normalize(join(pkg, urlPath))
    if (!path.startsWith(pkg)) throw new Error('traversal')
    const data = await readFile(path)
    res.setHeader('content-type', types[extname(path)] ?? 'application/octet-stream')
    res.end(data)
  } catch {
    res.statusCode = 404
    res.end('not found')
  }
})
await new Promise(resolve => server.listen(0, resolve))
const origin = `http://localhost:${server.address().port}`
const launchOptions = {
  headless: !flags.headed,
  // without it performance.memory is bucketed and updated only now and then
  args: ['--enable-precise-memory-info'],
  ...(process.env.CHROMIUM_BIN ? { executablePath: process.env.CHROMIUM_BIN } : {}),
}

// ---------------------------------------------------------- the backup tar --
/** xorshift32: deterministic, fast enough to fill hundreds of MB. */
function prng(seed) {
  let s = seed >>> 0 || 1
  return () => {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    return (s >>>= 0)
  }
}

/** Blob sizes for a shape, adding up to (about) `total` bytes. */
function blobSizes(shape, total, next) {
  const between = (lo, hi) => lo + Math.floor((next() / 2 ** 32) * (hi - lo))
  if (shape === 'many-small') return Array(Math.max(1, Math.round(total / (50 * KB)))).fill(50 * KB)
  if (shape === 'few-large') {
    const n = Math.max(1, Math.round(total / (10 * MB)))
    return Array(n).fill(Math.floor(total / n))
  }
  // mixed: a chat with mostly photos and the odd video. Below ~13 MB total the
  // video share is under one 5 MB video, so a smoke run is images only.
  const sizes = []
  let left = total
  for (let video = total * 0.4; video >= 5 * MB; ) {
    const s = Math.min(between(5 * MB, 20 * MB), Math.floor(video))
    sizes.push(s)
    video -= s
    left -= s
  }
  while (left > 0) {
    const s = Math.min(between(100 * KB, 300 * KB), left)
    sizes.push(s)
    left -= s
  }
  // blobdir order is hash order, so videos are scattered, not grouped
  for (let i = sizes.length - 1; i > 0; i--) {
    const j = Math.floor((next() / 2 ** 32) * (i + 1))
    ;[sizes[i], sizes[j]] = [sizes[j], sizes[i]]
  }
  return sizes
}

/** One ustar header block. Names here are always < 100 bytes. */
function tarHeader(name, size) {
  const h = Buffer.alloc(512)
  const octal = (n, width) => n.toString(8).padStart(width - 1, '0') + '\0'
  h.write(name, 0, 100)
  h.write(octal(0o644, 8), 100) // mode
  h.write(octal(0, 8), 108) // uid
  h.write(octal(0, 8), 116) // gid
  h.write(octal(size, 12), 124)
  h.write(octal(1_700_000_000, 12), 136) // mtime, fixed
  h.write('        ', 148) // checksum is computed with this field as spaces
  h.write('0', 156) // regular file
  h.write('ustar\x0000', 257)
  h.write(octal(h.reduce((a, b) => a + b, 0), 7) + ' ', 148)
  return h
}

/** Writes the tar to `path`; returns what is in it. */
function writeBackupTar(path, db) {
  const next = prng(seed)
  const fd = openSync(path, 'w')
  let bytes = 0
  const entry = (name, data) => {
    const pad = Buffer.alloc((512 - (data.length % 512)) % 512)
    for (const part of [tarHeader(name, data.length), data, pad]) bytes += writeSync(fd, part)
  }
  // database first, then the blobs: the order export_backup_stream writes
  entry(DB_NAME, db)
  const blobs = blobSizes(flags.shape, sizeMb * MB, next).map(size => {
    // incompressible content; names look like core's (hex hash + extension)
    const words = new Uint32Array(Math.ceil(size / 4))
    for (let i = 0; i < words.length; i++) words[i] = next()
    const data = Buffer.from(words.buffer, 0, size)
    const hex = Array.from({ length: 4 }, () => next().toString(16).padStart(8, '0')).join('')
    const name = hex + (size >= MB ? '.mp4' : '.jpg')
    entry(`${BLOBS_DIR}/${name}`, data)
    return { name, size, sha256: createHash('sha256').update(data).digest('hex') }
  })
  bytes += writeSync(fd, Buffer.alloc(1024)) // end of archive
  closeSync(fd)
  return { bytes, blobs }
}

/** A database to put in the backup: the pre-migrated template when the build
 * has one, else a freshly migrated account taken out of this build's wasm
 * (what gen-account-template.mjs does to make the template in the first
 * place). Either way it is the schema of the core under test. Padded to
 * --db-mb with an inert table so the db leg of the import (unpack to the
 * memfs, read back, swap into the sqlite VFS) carries a realistic size. */
async function makeDatabase(dir) {
  const raw = join(dir, 'raw.db')
  let source = 'wasm-dist/fresh_account.db.gz'
  if (existsSync(join(pkg, source))) {
    await writeFile(raw, gunzipSync(await readFile(join(pkg, source))))
  } else {
    source = 'migrated by the wasm core (no account template in wasm-dist)'
    const browser = await chromium.launch(launchOptions)
    try {
      const page = await browser.newPage()
      await page.goto(`${origin}/blank.html`)
      const taken = await page.evaluate(async () => {
        const wasm = await import('/wasm-dist/deltachat_wasm.js')
        await wasm.default()
        const b64 = bytes => {
          let s = ''
          for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
          return btoa(s)
        }
        const pending = new Map()
        const dc = await wasm.init(
          msg => {
            const m = JSON.parse(msg)
            if (m.id != null) pending.get(m.id)?.(m)
          },
          undefined,
          false // in-memory VFS: this never touches OPFS
        )
        await new Promise((resolve, reject) => {
          pending.set(1, m => (m.error ? reject(new Error(JSON.stringify(m.error))) : resolve()))
          dc.receive(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'add_account', params: [] }))
        })
        const toml = new TextDecoder().decode(dc.fs_read('/accounts/accounts.toml'))
        const path = `/accounts/${toml.match(/^dir = "(.+)"$/m)[1]}/dc.db`
        // the migrations are still in the -wal; node:sqlite replays it on open
        let wal = null
        try {
          wal = b64(wasm.take_db(`${path}-wal`))
        } catch {
          /* already checkpointed */
        }
        return { db: b64(wasm.take_db(path)), wal }
      })
      await writeFile(raw, Buffer.from(taken.db, 'base64'))
      if (taken.wal) await writeFile(`${raw}-wal`, Buffer.from(taken.wal, 'base64'))
    } finally {
      await browser.close()
    }
  }
  const db = new DatabaseSync(raw)
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'config'").get())
    throw new Error(`database from ${source} has no config table — not a migrated account`)
  const size = () => db.prepare('PRAGMA page_count').get().page_count * db.prepare('PRAGMA page_size').get().page_size
  if (dbMb * MB > size()) {
    const next = prng(seed + 1)
    db.exec('CREATE TABLE bench_padding (x BLOB)')
    const insert = db.prepare('INSERT INTO bench_padding VALUES (?)')
    db.exec('BEGIN')
    for (let n = size(); n < dbMb * MB; n += 64 * KB) insert.run(Uint8Array.from({ length: 64 * KB }, () => next()))
    db.exec('COMMIT')
  }
  // VACUUM INTO: one clean file, wal folded in, as an exported backup's db is
  const out = join(dir, 'backup.db')
  db.exec(`VACUUM INTO '${out.replaceAll("'", "''")}'`)
  db.close()
  return { source, bytes: await readFile(out) }
}

// ----------------------------------------------------------------- one run --
const round = n => Math.round(n * 10) / 10

/** Summed RSS in MB of every browser process of this profile (they all carry
 * its path on their command line). The one memory number here that sees the
 * worker's wasm linear memory — performance.memory is the page heap only, and
 * measureUserAgentSpecificMemory() counts the worker's JS but not its wasm.
 * Shared pages are counted once per process, so read it as peak minus
 * baseline. Linux only (/proc); null elsewhere. */
function profileRssMb(profile) {
  try {
    let pages = 0
    for (const pid of readdirSync('/proc')) {
      if (!/^\d+$/.test(pid)) continue
      try {
        if (readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(profile))
          pages += Number(readFileSync(`/proc/${pid}/statm`, 'utf8').split(' ')[1])
      } catch {
        /* the process went away mid-scan */
      }
    }
    return round((pages * 4096) / MB)
  } catch {
    return null
  }
}

async function runOnce(index, workDir, tarPath, blobs) {
  const profile = await mkdtemp(join(workDir, 'profile-'))
  // a persistent context = a real on-disk profile, fresh per run, so OPFS
  // starts empty and its writes hit the disk under --work-dir
  const context = await chromium.launchPersistentContext(profile, launchOptions)
  const lines = [] // { at: epoch ms in node, type, text }
  const errors = []
  try {
    const page = context.pages()[0] ?? (await context.newPage())
    // worker console output arrives on the page's console event in Chromium
    page.on('console', m => {
      const text = m.text()
      if (/^(\[bench\]|opfs)/.test(text)) lines.push({ at: Date.now(), type: m.type(), text })
      if (/panicked at/.test(text)) {
        errors.push(text)
        console.error('[page PANIC]', text)
      }
    })
    page.on('pageerror', e => {
      errors.push(e.message)
      console.error('[pageerror]', e.message)
    })

    await page.goto(`${origin}/bench.html`)
    const boot = await page.evaluate(() => window.ready)
    // a path, not a buffer: the page gets a disk-backed File, like a real pick
    await page.setInputFiles('#file', tarPath)

    // hash-check the first, the last, the largest and a spread in between
    const largest = blobs.reduce((best, b, i) => (b.size > blobs[best].size ? i : best), 0)
    const spread = Array.from({ length: 16 }, (_, i) => Math.floor((i * (blobs.length - 1)) / 15))
    const sample = [...new Set([...spread, largest])]
    const pageBlobs = blobs.map(({ name, size, sha256 }) => ({ name, size, sha256 }))

    const rss = { baselineMb: profileRssMb(profile) }
    rss.peakMb = rss.baselineMb
    const sampler = setInterval(() => (rss.peakMb = Math.max(rss.peakMb, profileRssMb(profile))), 100)
    const r = await page
      .evaluate(o => window.bench.run(o), {
        flushAfterStage: flags['flush-after-stage'],
        blobs: pageBlobs,
        sample,
      })
      .finally(() => clearInterval(sampler))
    rss.endMb = profileRssMb(profile)
    rss.peakMb = Math.max(rss.peakMb, rss.endMb)

    // durability: same profile, new page + worker, memfs rebuilt from OPFS
    await page.reload()
    const reboot = await page.evaluate(() => window.ready)
    const afterReload = await page.evaluate(
      ([id, b, s]) => window.bench.sanity(id, b, s),
      [r.accountId, pageBlobs, sample]
    )

    // ---- derive ----
    const t0 = r.t.arrayBufferStart
    const rel = Object.fromEntries(Object.entries(r.t).map(([k, v]) => [k, round(v - t0)]))
    const events = r.events.map(([at, progress]) => [round(at - t0), progress])
    const sinceImport = at => (at == null ? null : round(at - rel.importStart))
    const firstAt = pred => events.find(([, p]) => pred(p))?.[0]
    const lastAt = pred => events.findLast(([, p]) => pred(p))?.[0]
    const drainSteps = [] // first sighting of each progress value above 850
    for (const [at, p] of events)
      if (p > 850 && p < 1000 && !drainSteps.some(([, seen]) => seen === p)) drainSteps.push([sinceImport(at), p])
    const timeline = {
      // all relative to the moment import_backup was sent
      first: sinceImport(events[0]?.[0]),
      // 850 = blobs unpacked and the db swapped into sqlite (core emits it
      // right before run_migrations). The tar reader would emit it too on
      // reading the last byte, but stops short of the archive's end padding,
      // so in practice there is one; `last850` is here in case there are two.
      p850: sinceImport(firstAt(p => p >= 850)),
      last850: sinceImport(lastAt(p => p === 850)),
      drainFirst: drainSteps[0]?.[0] ?? null,
      p999: sinceImport(firstAt(p => p === 999)),
      p1000: sinceImport(firstAt(p => p === 1000)),
      drainSteps,
    }
    const timedOut = lines.some(l => l.text.includes('flush_pending timed out'))
    const blobBytes = blobs.reduce((a, b) => a + b.size, 0)
    const durable = s =>
      s.accountPresent && s.blobs?.present === blobs.length && s.blobs.problems.length === 0 && s.opfs.blobs.bytes >= blobBytes
    const ok =
      !r.importError && r.flushFailed === 0 && !timedOut && errors.length === 0 && durable(r.afterImport) && durable(afterReload)

    const ms = {
      arrayBuffer: round(rel.arrayBufferEnd),
      fsWritePost: round(rel.fsWritePosted - rel.arrayBufferEnd),
      fsWrite: round(rel.fsWriteEnd - rel.arrayBufferEnd),
      ...(flags['flush-after-stage'] ? { stageFlush: round(rel.stageFlushEnd - rel.fsWriteEnd) } : {}),
      import: round(rel.importEnd - rel.importStart),
      'import: first event': timeline.first,
      'import: 850 (unpacked)': timeline.p850,
      'import: drain starts (>850)': timeline.drainFirst,
      'import: 999': timeline.p999,
      'import: 1000': timeline.p1000,
      finalFlush: round(rel.finalFlushEnd - rel.importEnd),
      removeStaged: round(rel.removeEnd - rel.removeStart),
      'total (pick -> durable)': round(rel.finalFlushEnd),
      boot: round(boot.bootMs),
      'boot after reload': round(reboot.bootMs),
      ...(rss.baselineMb == null ? {} : { 'browser RSS growth, peak (MB)': round(rss.peakMb - rss.baselineMb) }),
    }
    return {
      run: index,
      ok,
      ms,
      coreVersion: boot.coreVersion,
      crossOriginIsolated: boot.crossOriginIsolated,
      importError: r.importError,
      flush: { failed: r.flushFailed, timedOut, stageFailed: r.stageFlushFailed, removeFailed: r.removeFlushFailed },
      t: rel,
      timeline,
      events,
      console: lines.map(l => ({ ms: round(l.at - t0), type: l.type, text: l.text })),
      errors,
      memory: { ...r.memory, browserRss: rss },
      storage: { start: r.storageStart, afterImport: r.storageAfterImport, afterReload: afterReload.storage },
      opfs: {
        afterImport: r.opfsAfterImport, // staged archive still in the memfs
        afterRemove: r.afterImport.opfs,
        afterReload: afterReload.opfs,
      },
      sanity: { afterImport: r.afterImport, afterReload },
    }
  } finally {
    await context.close()
    await rm(profile, { recursive: true, force: true })
  }
}

// --------------------------------------------------------------------- main --
const median = xs => {
  const s = [...xs].sort((a, b) => a - b)
  return s.length % 2 ? s[(s.length - 1) / 2] : round((s[s.length / 2 - 1] + s[s.length / 2]) / 2)
}
const mb = n => (n < MB ? `${Math.round(n / KB)} KB` : `${round(n / MB)} MB`)

const workDir = await mkdtemp(join(resolve(flags['work-dir']), 'bench-backup-import-'))
let failed = false
try {
  const db = await makeDatabase(workDir)
  const tarPath = join(workDir, 'backup.tar')
  const tar = writeBackupTar(tarPath, db.bytes)
  const sizes = tar.blobs.map(b => b.size)
  let fsType = null
  try {
    fsType = execFileSync('stat', ['-f', '-c', '%T', workDir], { encoding: 'utf8' }).trim()
  } catch {
    /* not GNU stat — leave it unknown */
  }
  const meta = {
    date: new Date().toISOString(),
    shape: flags.shape,
    seed,
    runs,
    flushAfterStage: flags['flush-after-stage'],
    coi: flags.coi,
    pkg,
    wasmSha256: createHash('sha256').update(readFileSync(join(pkg, 'wasm-dist/deltachat_wasm_bg.wasm'))).digest('hex'),
    tar: {
      bytes: tar.bytes,
      dbBytes: db.bytes.length,
      dbSource: db.source,
      blobs: sizes.length,
      blobBytes: sizes.reduce((a, b) => a + b, 0),
      blobMin: Math.min(...sizes),
      blobMedian: median(sizes),
      blobMax: Math.max(...sizes),
      blobsOver1MB: sizes.filter(s => s >= MB).length,
    },
    host: { cpus: cpus().length, cpu: cpus()[0]?.model, node: process.version, workDir, workDirFs: fsType },
  }
  console.log(
    `backup.tar: ${mb(tar.bytes)} — db ${mb(db.bytes.length)} (${db.source}), ` +
      `${sizes.length} blobs ${mb(meta.tar.blobBytes)} (${flags.shape}: ${mb(meta.tar.blobMin)}..${mb(meta.tar.blobMax)}, ` +
      `${meta.tar.blobsOver1MB} over 1 MB)`
  )
  console.log(`profiles + tar under ${workDir} (${fsType ?? 'unknown fs'}); ${runs} run(s)\n`)

  const results = []
  for (let i = 1; i <= runs; i++) {
    const r = await runOnce(i, workDir, tarPath, tar.blobs)
    results.push(r)
    meta.coreVersion = r.coreVersion
    const s = r.sanity
    console.log(
      `run ${i}: ${r.ok ? 'OK' : 'FAIL'} — import ${r.ms.import} ms, total ${r.ms['total (pick -> durable)']} ms; ` +
        `flush failed=${r.flush.failed} timedOut=${r.flush.timedOut}; ` +
        `blobs in memfs ${s.afterImport.blobs?.present}/${sizes.length}, after reload ${s.afterReload.blobs?.present}/${sizes.length}; ` +
        `OPFS blobs ${r.opfs.afterReload.blobs.files} files ${mb(r.opfs.afterReload.blobs.bytes)}; ` +
        `staged tar in OPFS after import: ${mb(r.opfs.afterImport.tmp.bytes)}; ` +
        `${r.console.length} [bench]/opfs console line(s)`
    )
    for (const problem of [
      r.importError,
      ...r.errors,
      ...(s.afterImport.blobs?.problems ?? []),
      ...(s.afterReload.blobs?.problems ?? []).map(p => `after reload: ${p}`),
    ])
      if (problem) console.log(`  ! ${problem}`)
    if (!r.ok) failed = true
  }

  const stats = {}
  for (const key of Object.keys(results[0].ms)) {
    const xs = results.map(r => r.ms[key]).filter(x => x != null)
    if (xs.length) stats[key] = { median: median(xs), min: Math.min(...xs), max: Math.max(...xs), n: xs.length }
  }
  const pad = (s, w) => String(s).padStart(w)
  console.log(`\n${'ms'.padEnd(32)}${pad('median', 10)}${pad('min', 10)}${pad('max', 10)}`)
  for (const [key, s] of Object.entries(stats))
    console.log(`${key.padEnd(32)}${pad(s.median, 10)}${pad(s.min, 10)}${pad(s.max, 10)}`)
  console.log('("import: …" rows are ms after import_backup was sent, as seen by the page)')

  if (flags.out) {
    await writeFile(flags.out, JSON.stringify({ meta, stats, runs: results }, null, 1))
    console.log(`\nwrote ${flags.out}`)
  }
} catch (err) {
  console.error('FAIL:', err.stack ?? err)
  failed = true
} finally {
  await rm(workDir, { recursive: true, force: true })
  clearTimeout(watchdog)
  server.close()
}
process.exit(failed ? 1 : 0)

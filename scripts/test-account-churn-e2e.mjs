// Regression e2e for the post-#75 boot CANTOPEN incident (fixed in
// e01d820, "opfs: reclaim sahpool slots of removed accounts; gate the
// self-heal"): `remove_account` removed only the memfs keys, never the
// account's sqlite files -- those live SOLELY in the opfs-sahpool VFS and
// never touch the memfs -- so every removed account permanently burned one
// of the pool's fixed 32 slots. Enough add+remove churn (a handful of users
// trying an account then deleting it, or an account removed after a bad
// login) filled the pool; the next database open failed
// "unable to open database file" (SQLITE_CANTOPEN, "Error code 14"), at
// BOOT too, and the self-heal made it worse -- quarantining a perfectly
// valid accounts.toml and rebuilding it identically (a boot loop).
//
// This test churns ~32 add+remove cycles (enough to have saturated the
// pre-fix 32-slot ceiling well before the last cycle -- the repro this test
// supersedes, scripts/repro-pool-leak-on-remove.mjs, broke around cycle 29
// with only 3 live accounts) around 3 permanently-live accounts, then adds a
// 4th keeper, reloads, and asserts:
//   (a) no CANTOPEN/"Error code 14" anywhere in the console
//   (b) no "accounts.toml is corrupt" self-heal line
//   (c) all 4 keeper accounts + their displayname fingerprints survive reload
//   (d) pool forensics stay bounded: named sahpool slots don't grow with the
//       cycle count -- they track live accounts plus a small constant
//       (asserted as named <= live + 6), where pre-fix every cycle leaked
//       one more slot forever.
//
// Modeled on scripts/test-account-ids-e2e.mjs (rpc/boot/reload harness,
// fingerprint-via-displayname pattern) and the pool-forensics helpers in the
// uncommitted scripts/repro-pool-leak-on-remove.mjs (which first isolated
// this failure mode and is superseded by this committed test).
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const root = fileURLToPath(new URL('../packages/core-wasm', import.meta.url))
const types = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.wasm': 'application/wasm',
  '.json': 'application/json',
}

const server = createServer(async (req, res) => {
  try {
    const urlPath = decodeURIComponent(new URL(req.url, 'http://localhost').pathname)
    const path = normalize(join(root, urlPath))
    if (!path.startsWith(root)) throw new Error('traversal')
    const data = await readFile(path)
    res.setHeader('content-type', types[extname(path)] ?? 'application/octet-stream')
    res.end(data)
  } catch {
    res.statusCode = 404
    res.end('not found')
  }
})
await new Promise(resolve => server.listen(0, resolve))
const port = server.address().port

const CHURN_CYCLES = Number(process.argv[2] ?? 32) // add+remove cycles

const watchdog = setTimeout(() => {
  console.error('FAIL: global watchdog (6 min) — test hung')
  server.close()
  process.exit(1)
}, 360_000)

const browser = await chromium.launch()
const context = await browser.newContext()
const page = await context.newPage()
const consoleTail = []
page.on('console', m => {
  const t = m.text()
  consoleTail.push(t.slice(0, 1000))
  if (/panicked at/.test(t)) console.error('[page PANIC]', t)
})
page.on('pageerror', e => console.error('[pageerror]', e.message))

const rpc = (method, ...args) =>
  page.evaluate(([m, a]) => window.rpc.request(m, a), [method, args])

const url = `http://localhost:${port}/example/index.html` // persistence ON (default)

let failed = false
const fail = msg => {
  console.error('FAIL:', msg)
  failed = true
}

const bootAndWait = async (timeout = 60_000) => {
  await page.waitForFunction(
    () => !!window.__systemInfo || document.getElementById('fatal-hint')?.style.display === 'block',
    null, { timeout }
  )
}
const readFatalHint = () =>
  page.evaluate(() => document.getElementById('fatal-hint')?.innerText || null)

// Pool forensics: read the sahpool opaque-file headers from the main thread
// (OPFS is origin-scoped; directory listing + reading a file's bytes doesn't
// need the worker's exclusive sync-access-handle lock on most engines, though
// a file the worker currently holds open may throw -- ignored here, we only
// count what we CAN name).
const enumeratePool = async () => page.evaluate(async () => {
  const root = await navigator.storage.getDirectory()
  let sahpoolDir
  try { sahpoolDir = await root.getDirectoryHandle('.opfs-sahpool') }
  catch { return { fileCount: 0, named: [] } }
  const opaque = await sahpoolDir.getDirectoryHandle('.opaque')
  const named = []
  let fileCount = 0
  for await (const [, handle] of opaque.entries()) {
    fileCount++
    try {
      const file = await handle.getFile()
      const buf = await file.arrayBuffer()
      const bytes = new Uint8Array(buf, 0, Math.min(512, buf.byteLength))
      let end = bytes.indexOf(0)
      if (end === -1) end = bytes.length
      const name = new TextDecoder('utf-8', { fatal: false })
        .decode(bytes.subarray(0, end)).replace(/[^\x20-\x7e]/g, '')
      if (name) named.push(name)
    } catch { /* held by worker; ignore for this coarse pass */ }
  }
  return { fileCount, named }
})

const PROD_ERRORS = ['unable to open database file', 'Error code 14', 'accounts.toml is corrupt', 'self-heal failed']
const findProdErrors = () => PROD_ERRORS.filter(needle => consoleTail.some(l => l.includes(needle)))

try {
  await page.goto(url)
  await bootAndWait()
  console.log('OK: core booted fresh (persistence on, empty origin)')

  // 3 permanently-live accounts, fingerprinted via displayname (survives
  // independently of accounts.toml, per test-account-ids-e2e.mjs's rationale).
  const ids = []
  const fingerprints = new Map()
  for (let n = 1; n <= 3; n++) {
    const id = await rpc('add_account')
    const name = `keeper-${n}`
    await rpc('set_config', id, 'displayname', name)
    ids.push(id)
    fingerprints.set(id, name)
  }
  console.log(`OK: 3 permanently-live accounts created: ${JSON.stringify(ids)}`)

  // ~32 add+remove churn cycles -- each permanently leaked a pool slot
  // pre-fix. 3 live accounts stay untouched throughout.
  let brokeAt = null
  for (let c = 1; c <= CHURN_CYCLES; c++) {
    let churnId
    let stageErr = null
    try {
      churnId = await rpc('add_account')
      await rpc('set_config', churnId, 'displayname', `churn-${c}`)
    } catch (e) {
      stageErr = `create failed: ${e.message}`
    }
    if (!stageErr) {
      try {
        await rpc('remove_account', churnId)
      } catch (e) {
        stageErr = `remove failed: ${e.message}`
      }
    }
    const prodErrs = findProdErrors()
    if (stageErr || prodErrs.length > 0) {
      brokeAt = { cycle: c, stageErr, prodErrs }
      console.error(`FAIL: churn cycle ${c} broke: ${JSON.stringify(brokeAt)}`)
      for (const l of consoleTail) if (PROD_ERRORS.some(n => l.includes(n))) console.error('  |', l)
      fail(`churn cycle ${c} hit a production-error symptom or an RPC failure — pool slot leak regressed`)
      break
    }
  }
  if (!brokeAt) console.log(`OK: ${CHURN_CYCLES} add+remove churn cycles completed with no CANTOPEN/heal symptoms`)

  // 4th keeper account, created AFTER the churn (mirrors the late-write
  // coverage in test-account-ids-e2e.mjs, and exercises add_account right
  // after the pool has absorbed the churn).
  if (!failed) {
    const id4 = await rpc('add_account')
    const name4 = 'keeper-4'
    await rpc('set_config', id4, 'displayname', name4)
    ids.push(id4)
    fingerprints.set(id4, name4)
    console.log(`OK: 4th keeper account created after churn: ${id4}`)
  }

  const poolBeforeReload = await enumeratePool()
  console.log(`pool before reload: fileCount=${poolBeforeReload.fileCount} namedSlots=${poolBeforeReload.named.length}`)

  // -- reload: this is where boot re-opens every account in accounts.toml,
  // and where the pre-fix incident's CANTOPEN + heal-quarantine-loop fired --
  console.log('\n--- reload after churn ---')
  await page.reload()
  let bootOk = true
  try { await bootAndWait(60_000) } catch { bootOk = false }
  await page.waitForTimeout(500)
  const sysInfo = await page.evaluate(() => window.__systemInfo ?? null).catch(() => null)
  const fatalHint = await readFatalHint().catch(() => null)
  console.log(`post-churn reload: bootOk=${bootOk} systemInfo=${!!sysInfo} fatalHint=${JSON.stringify(fatalHint)}`)

  if (!failed) {
    if (!bootOk || !sysInfo) {
      fail(`boot failed after churn reload (bootOk=${bootOk} systemInfo=${!!sysInfo} fatalHint=${JSON.stringify(fatalHint)})`)
    }
  }

  // (a) no CANTOPEN/"Error code 14" anywhere in the console
  const cantopen = consoleTail.filter(l => l.includes('Error code 14') || l.includes('unable to open database file'))
  if (cantopen.length > 0) {
    fail(`SQLITE_CANTOPEN symptom seen in console (${cantopen.length} line(s)) — pool slot leak regressed`)
    for (const l of cantopen) console.error('  |', l)
  } else {
    console.log('OK: no "Error code 14" / CANTOPEN anywhere in console')
  }

  // (b) no "accounts.toml is corrupt" heal line
  const healLines = consoleTail.filter(l => l.includes('accounts.toml is corrupt'))
  if (healLines.length > 0) {
    fail(`self-heal fired ("accounts.toml is corrupt") on a valid config — heal gating regressed`)
    for (const l of healLines) console.error('  |', l)
  } else {
    console.log('OK: no "accounts.toml is corrupt" self-heal line (config was never bogusly quarantined)')
  }

  // (c) all 4 keeper accounts present with fingerprints after reload
  if (!failed) {
    const gotIds = await rpc('get_all_account_ids')
    const gotSorted = [...gotIds].sort((a, b) => a - b)
    const wantSorted = [...ids].sort((a, b) => a - b)
    if (JSON.stringify(gotSorted) !== JSON.stringify(wantSorted)) {
      fail(`account id set changed across churn+reload. want [${wantSorted}], got [${gotSorted}]`)
    } else {
      for (const id of ids) {
        const displayname = await rpc('get_config', id, 'displayname')
        const want = fingerprints.get(id)
        if (displayname !== want) {
          fail(`account ${id} fingerprint mismatch after churn+reload. want "${want}", got "${displayname}"`)
        }
      }
      if (!failed) console.log(`OK: all ${ids.length} keeper accounts + fingerprints survived churn + reload`)
    }
  }

  // (d) pool forensics: named slots stay bounded, not growing with cycle
  // count. Pre-fix, every churn cycle leaked one more named slot forever;
  // fixed, named tracks live accounts (ids.length) plus a small constant
  // (transient wal/journal + in-flight opens) regardless of CHURN_CYCLES.
  // BEST-EFFORT ONLY: the worker holds exclusive SAHs on pooled files, so
  // getFile() throws for most of them from here and `named` undercounts —
  // this assertion is a tripwire, not the test's teeth. The real regression
  // coverage is (a)/(b): the CANTOPEN / heal console scan, which is what
  // caught the pre-fix leak (saturation at cycle 29).
  const finalPool = await enumeratePool()
  const liveAccounts = ids.length
  const boundedLimit = liveAccounts + 6
  console.log(`final pool: fileCount=${finalPool.fileCount} namedSlots=${finalPool.named.length} liveAccounts=${liveAccounts} boundedLimit=${boundedLimit}`)
  if (finalPool.named.length > boundedLimit) {
    fail(
      `pool forensics: named slots (${finalPool.named.length}) exceed live accounts + 6 (${boundedLimit}) ` +
      `after ${CHURN_CYCLES} churn cycles — looks like the pre-fix per-removal leak (named slot count should ` +
      `track live accounts, not churn cycles)`
    )
  } else {
    console.log(`OK: pool forensics bounded (named=${finalPool.named.length} <= live+6=${boundedLimit}), not growing with churn cycle count`)
  }

  // (e) OPFS mirror: a directory removed and re-created in one session. The
  // flusher caches directory handles (opfs.rs DIR_CACHE) and must drop the
  // ones under a removed path. If it kept them, the write below would go
  // through a dangling handle, fail, and only succeed on the retry — so the
  // retry warning is the one symptom, and the assertion with teeth here.
  console.log('\n--- remove + re-create a directory (mirror handle cache) ---')
  const mark = consoleTail.length
  const fsOp = (op, ...a) => page.evaluate(([o, x]) => window.core[o](...x), [op, a])
  const bytes = n => page.evaluate(([n]) => window.core.fsWrite(n, new Uint8Array([1, 2, 3])), [n])
  await bytes('/t/d/sub/a')
  await fsOp('fsFlush')
  await fsOp('fsRemove', '/t/d')
  await fsOp('fsFlush')
  await bytes('/t/d/sub/b')
  const lost = await fsOp('fsFlush')
  await page.reload()
  await bootAndWait(60_000)
  const [hasA, hasB] = [await fsOp('fsExists', '/t/d/sub/a'), await fsOp('fsExists', '/t/d/sub/b')]
  const retried = consoleTail.slice(mark).filter(l => /opfs write-through failed/.test(l))
  if (lost !== 0 || hasA || !hasB || retried.length) {
    fail(`mirror handle cache: lost=${lost} removed file back=${hasA} new file present=${hasB} retries=${retried.length}`)
  } else {
    console.log('OK: re-created directory mirrored without a stale handle; removed file stayed gone')
  }

  // (f) the flusher skips removing paths it believes never reached OPFS
  // (opfs.rs MIRRORED). Files and directories mirrored in a PREVIOUS session
  // must still be removed (block (e) reloaded, so /t/d/sub/b is one), as must
  // one mirrored, removed and re-created. A temp file moved away before the
  // flusher ran leaves nothing. OPFS is read directly: after a reload the
  // memfs would show the same, but only the mirror itself is the claim here.
  console.log('\n--- removals reach the mirror, across sessions too ---')
  const mirrored = () => page.evaluate(async () => {
    const out = []
    const walk = async (dir, path) => {
      for await (const [name, h] of dir.entries()) {
        out.push(`${path}/${name}`)
        if (h.kind === 'directory') await walk(h, `${path}/${name}`)
      }
    }
    const root = await navigator.storage.getDirectory()
    const memfs = await root.getDirectoryHandle('memfs')
    await walk(await memfs.getDirectoryHandle('t'), '/t')
    return out.sort()
  })
  const expectMirror = async (what, ...want) => {
    const failedWrites = await fsOp('fsFlush')
    const got = await mirrored()
    if (failedWrites || JSON.stringify(got) !== JSON.stringify(want)) {
      fail(`${what}: failed writes=${failedWrites} want ${JSON.stringify(want)}, OPFS has ${JSON.stringify(got)}`)
    } else {
      console.log(`OK: ${what}`)
    }
  }
  await bytes('/t/keep')
  await bytes('/t/old/x/y')
  await expectMirror('files are mirrored', '/t/d', '/t/d/sub', '/t/d/sub/b', '/t/keep', '/t/old', '/t/old/x', '/t/old/x/y')
  await page.reload()
  await bootAndWait(60_000)
  await fsOp('fsRemove', '/t/d/sub/b')
  await fsOp('fsRemove', '/t/old')
  await expectMirror('file and directory of a previous session are removed', '/t/d', '/t/d/sub', '/t/keep')
  // no await between the messages: write + remove may reach the flusher as one
  const churnFile = (path, last) => page.evaluate(async ([p, l]) => {
    const ops = []
    for (let i = 0; i < 20; i++) ops.push(window.core.fsWrite(p, new Uint8Array([i])), window.core.fsRemove(p))
    if (l) ops.push(window.core.fsWrite(p, new Uint8Array([99])))
    await Promise.all(ops)
  }, [path, last])
  await churnFile('/t/keep', false)
  await churnFile('/t/new', false)
  await expectMirror('write + remove without a flush leaves nothing', '/t/d', '/t/d/sub')
  await churnFile('/t/new', true)
  await expectMirror('re-created file is mirrored', '/t/d', '/t/d/sub', '/t/new')
  await fsOp('fsRemove', '/t/new')
  await expectMirror('and removed again', '/t/d', '/t/d/sub')

  // (g) file writes overlap in the flusher, everything else waits its turn
  // (limits.rs next_batch). A directory removed while its files are still
  // being written must not lose to an open file; a file rewritten while its
  // previous write is in flight must end with the last content.
  console.log('\n--- overlapping file writes ---')
  const markG = consoleTail.length
  const afterSomeWrites = await page.evaluate(async () => {
    const core = window.core
    const ops = []
    const files = []
    for (let i = 0; i < 100; i++) files.push(core.fsWrite(`/t/many/${i}`, new Uint8Array(50_000).fill(i)))
    await Promise.all(files)
    // wait until the mirror has some of them but not all, then remove
    const memfs = await (await navigator.storage.getDirectory()).getDirectoryHandle('memfs')
    let seen = 0
    for (const end = Date.now() + 5000; !seen && Date.now() < end; ) {
      try {
        const many = await (await memfs.getDirectoryHandle('t')).getDirectoryHandle('many')
        for await (const _ of many.keys()) seen++
      } catch { /* not there yet */ }
    }
    ops.push(core.fsRemove('/t/many'))
    // shrinking, with other files in between to share the batches
    for (let i = 0; i < 60; i++) {
      ops.push(core.fsWrite('/t/same', new Uint8Array(1000 - i).fill(i)))
      ops.push(core.fsWrite(`/t/other${i % 3}`, new Uint8Array([i])))
    }
    await Promise.all(ops)
    return seen
  })
  console.log(`(directory removed with ${afterSomeWrites} of 100 files in the mirror)`)
  await expectMirror('files written, then their directory removed mid-write: nothing left, nothing lost',
    '/t/d', '/t/d/sub', '/t/other0', '/t/other1', '/t/other2', '/t/same')
  const same = await page.evaluate(async () => {
    const memfs = await (await navigator.storage.getDirectory()).getDirectoryHandle('memfs')
    const file = await (await (await memfs.getDirectoryHandle('t')).getFileHandle('same')).getFile()
    const data = new Uint8Array(await file.arrayBuffer())
    return { length: data.length, last: data.every(b => b === 59) }
  })
  const retriedG = consoleTail.slice(markG).filter(l => /opfs write-through failed/.test(l)).length
  if (same.length !== 941 || !same.last || retriedG) {
    fail(`rewritten file: ${JSON.stringify(same)}, want 941 bytes of 59; retries=${retriedG}`)
  } else {
    console.log('OK: file rewritten 60 times ends with the last content, no retries')
  }
  // a removal the browser refuses (here: the page holds the file open for
  // writing) must be reported as lost, not dropped: the file would be back
  // at the next boot
  const refused = await page.evaluate(async () => {
    const memfs = await (await navigator.storage.getDirectory()).getDirectoryHandle('memfs')
    const handle = await (await memfs.getDirectoryHandle('t')).getFileHandle('same')
    const writable = await handle.createWritable()
    await window.core.fsRemove('/t/same')
    const lost = await window.core.fsFlush()
    await writable.abort()
    return lost
  })
  if (refused !== 1) fail(`refused removal: fsFlush reported ${refused} lost writes, want 1`)
  else console.log('OK: a removal the browser refuses is reported as a lost write')

  console.log('\n--- console lines matching corruption/heal/CANTOPEN (verbatim) ---')
  for (const l of consoleTail) {
    if (/corrupt|quarantin|rebuil|heal|CANTOPEN|Error code 14|unable to open database|reclaimed.*orphan/i.test(l)) {
      console.log('  |', l)
    }
  }

  if (!failed) console.log(`\nPASS: ${CHURN_CYCLES} add+remove churn cycles left no CANTOPEN/heal symptoms, pool stayed bounded, all keeper accounts survived reload`)
} catch (err) {
  console.error('FAIL:', err.message)
  console.error('--- last page console lines ---')
  console.error(consoleTail.slice(-150).join('\n'))
  failed = true
} finally {
  clearTimeout(watchdog)
  await browser.close()
  server.close()
}
process.exit(failed ? 1 : 0)

// Screenshot + self-check harness for sticker packs (core sticker packs +
// desktop sticker pack UI) — FULLY OFFLINE like scripts/shot-reactions.mjs: an
// in-process mock madmail server provides the accounts.
//
// Bob sends Alice a StickersBot-style pack zip, a zip that is no pack, and a
// sticker. Alice sees a pack card for the first zip only, looks through the
// whole pack (big preview on hover / Enter), adds it from there, finds
// it in the picker, and in Manage Stickers makes a pack, drags a sticker into
// it, saves the sticker Bob sent from "From Your Chats", adds the pack of her
// other profile, and exports a pack as a zip that is a pack again. The backup
// export confirmation mentions the packs. Shots go to .cache/sticker-shots/.
//
// Requires packages/core-wasm built and packages/web-app assembled+built.
// Run:  node scripts/shot-sticker-packs.mjs
// (CHROMIUM_BIN=/path/to/chrome overrides the playwright-managed browser.)
import { mkdir, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { startServers } from './harness.mjs'
import { startMockMadmail } from './mock-madmail.mjs'

const { zipSync, unzipSync } = createRequire(
  new URL('../packages/web-app/package.json', import.meta.url)
)('fflate')

const SHOTS = fileURLToPath(new URL('../.cache/sticker-shots/', import.meta.url))
await mkdir(SHOTS, { recursive: true })
const APP_PORT = 8679

const mock = await startMockMadmail()
const QR = `webimapaccount:127.0.0.1:${mock.port}`
const { cleanup, watchdog } = await startServers({
  app: APP_PORT,
  settleMs: 700,
  watchdogMs: 420_000,
})
const browser = await chromium.launch(
  process.env.CHROMIUM_BIN ? { executablePath: process.env.CHROMIUM_BIN } : {}
)
const page = await browser.newPage({ viewport: { width: 1100, height: 800 } })
page.on('pageerror', e => console.error('[pageerror]', e.message))
await page.addInitScript(() => {
  Object.defineProperty(window, 'eval', { value: window.eval, writable: false })
})
const rpc = (method, ...args) =>
  page.evaluate(([m, a]) => window.exp.rpc[m](...a), [method, args])
const until = async (fn, label) => {
  const deadline = Date.now() + 120_000
  while (Date.now() < deadline) {
    if (await fn()) return
    await new Promise(r => setTimeout(r, 300))
  }
  throw new Error(`timeout waiting for ${label}`)
}
const expect = (cond, msg) => {
  if (!cond) throw new Error(msg)
  console.log(`OK: ${msg}`)
}
const shot = async name => {
  await page.waitForTimeout(700)
  await page.screenshot({ path: `${SHOTS}/${name}.png` })
  console.log(`shot: ${SHOTS}/${name}.png`)
}
/** a 256px webp sticker: an emoji on a transparent background */
const stickerWebp = emoji =>
  page.evaluate(async e => {
    const c = new OffscreenCanvas(256, 256)
    const g = c.getContext('2d')
    g.font = '200px sans-serif'
    g.textAlign = 'center'
    g.textBaseline = 'middle'
    g.fillText(e, 128, 140)
    const bytes = new Uint8Array(await (await c.convertToBlob({ type: 'image/webp' })).arrayBuffer())
    return btoa(String.fromCharCode(...bytes))
  }, emoji)
const writeTemp = (name, b64) =>
  page.evaluate(([n, b]) => window.exp.runtime.writeTempFileFromBase64(n, b), [name, b64])
const b64 = bytes => Buffer.from(bytes).toString('base64')

let failed = false
try {
  await page.goto(`http://localhost:${APP_PORT}/main.html`)
  await page.waitForFunction(() => window.__coreSystemInfo, null, { timeout: 120_000 })
  const setup = async name => {
    const id = await rpc('addAccount')
    await rpc('addTransportFromQr', id, QR)
    await rpc('setConfig', id, 'displayname', name)
    await rpc('startIo', id)
    return id
  }
  const aliceId = await setup('Alice Weber')
  const bobId = await setup('Bob Martinez')
  const workId = await setup('Alice (Work)')

  // Alice's other profile has a pack of its own.
  const workPack = await rpc('createStickerPack', workId, 'Office Life')
  for (const [i, e] of ['☕', '💼', '📎', '🖨️'].entries()) {
    const path = await writeTemp(`w${i}.webp`, await stickerWebp(e))
    await rpc('addStickerFromFile', workId, workPack, path, `w${i}.webp`)
  }

  // Bob -> Alice: a pack zip in StickersBot's layout, a zip that is no
  // pack, and a single sticker.
  const [aliceAtBob] = await rpc('importVcardContents', bobId, await rpc('makeVcard', aliceId, [1]))
  const dm = await rpc('createChatByContactId', bobId, aliceAtBob)
  const animals = ['🐶', '🐱', '🦊', '🐼', '🐨', '🦁', '🐸', '🐵']
  const packFiles = {}
  for (const [i, e] of animals.entries()) {
    packFiles[`Cute%20Animals/${i + 1}.animal+${e}.webp`] = Buffer.from(await stickerWebp(e), 'base64')
  }
  const sendFile = async (name, bytes, viewtype = 'File') =>
    rpc('sendMsg', bobId, dm, { file: await writeTemp(name, b64(bytes)), filename: name, viewtype })
  await rpc('miscSendTextMessage', bobId, dm, 'Got you a sticker pack from StickersBot 🎁')
  await sendFile('Cute%20Animals-k2j4h1.zip', zipSync(packFiles))
  await sendFile('holiday-notes.zip', zipSync({ 'notes.txt': Buffer.from('not stickers') }))
  await sendFile('sloth.webp', Buffer.from(await stickerWebp('🦥'), 'base64'), 'Sticker')

  let chatAtAlice
  await until(async () => {
    const [entry] = await rpc('getChatlistEntries', aliceId, 0, null, null)
    if (!entry) return false
    chatAtAlice = entry
    const ids = await rpc('getMessageIds', aliceId, entry, false, false)
    const msgs = Object.values(await rpc('getMessages', aliceId, ids))
    return msgs.filter(m => m.file && m.downloadState === 'Done').length === 3
  }, 'all three attachments at Alice')
  await rpc('acceptChat', aliceId, chatAtAlice)

  await page.reload()
  await page.locator('#new-chat-button').waitFor({ state: 'visible', timeout: 120_000 })
  if (!(await page.getByTestId(`selected-account:${aliceId}`).count())) {
    await page.getByTestId(`account-item-${aliceId}`).click()
    await page.getByTestId(`selected-account:${aliceId}`).waitFor({ state: 'attached', timeout: 30_000 })
  }
  await page.locator('.chat-list-item', { hasText: 'Bob Martinez' }).first().click()

  // Only the pack zip becomes a card.
  const card = page.getByTestId('sticker-pack-card')
  await card.waitFor({ timeout: 30_000 })
  await card.locator('img').nth(3).waitFor()
  expect((await card.count()) === 1, 'exactly one zip shows as a sticker pack card')
  expect((await card.textContent()).includes('Cute Animals'), 'card names the pack from the url-quoted folder')
  expect((await card.textContent()).includes('8 stickers'), 'card counts 8 stickers')
  expect(
    await page.locator('.message-attachment-generic', { hasText: 'holiday-notes.zip' }).count(),
    'the other zip stays a plain file tile'
  )
  await shot('01-pack-card-in-chat')

  // "View Pack" on the card first shows the whole pack.
  await card.getByRole('button', { name: 'View Pack' }).click()
  const inspector = page.getByTestId('sticker-pack-inspector')
  await inspector.waitFor({ timeout: 30_000 })
  for (const e of animals) await inspector.getByRole('button', { name: e, exact: true }).waitFor()
  expect(true, 'the inspector shows all 8 stickers, labeled with their file-name emojis')
  expect((await inspector.textContent()).includes('8 stickers'), 'the inspector counts 8 stickers')
  await shot('01b-pack-inspector')
  const big = page.getByTestId('sticker-big-preview')
  await inspector.getByRole('button', { name: '🦊', exact: true }).hover()
  await big.waitFor()
  expect((await big.textContent()).includes('🦊'), 'hovering a sticker shows it big with its emoji')
  await shot('01c-big-preview')
  await page.mouse.move(1, 1)
  await big.waitFor({ state: 'detached' })
  await inspector.getByRole('button', { name: '🐼', exact: true }).focus()
  await page.keyboard.press('Enter')
  await big.waitFor()
  await page.keyboard.press('Escape')
  await big.waitFor({ state: 'detached' })
  expect(await inspector.isVisible(), 'Enter opens the big preview, Escape closes only it')
  await page.keyboard.press('Escape')
  await inspector.waitFor({ state: 'detached' })

  // The card still is the zip: the message menu opens and exports it.
  await card.click({ button: 'right' })
  const [opened] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('menuitem', { name: 'Open Attachment' }).click(),
  ])
  expect(opened.suggestedFilename().endsWith('.zip'), 'Open Attachment opens the zip')
  await card.click({ button: 'right' })
  const [exportedZip] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('menuitem', { name: 'Export Attachment' }).click(),
  ])
  expect(
    Object.keys(unzipSync(new Uint8Array(await readFile(await exportedZip.path())))).length === 8,
    'Export Attachment saves the received zip intact'
  )

  // Empty sticker tab: find packs + import + manage.
  await page.getByRole('button', { name: 'Emoji' }).last().click()
  await page.getByRole('tab', { name: 'Sticker', exact: true }).click()
  await page.getByRole('button', { name: 'Find Sticker Packs' }).waitFor()
  await shot('02-empty-sticker-tab')
  // No packs yet: Manage Stickers explains where stickers come from.
  await page.getByRole('button', { name: 'Manage Stickers' }).click()
  const getStarted = page.getByTestId('sticker-packs-get-started')
  await getStarted.getByText('Get stickers').waitFor({ timeout: 30_000 })
  expect(
    (await getStarted.getByRole('button', { name: 'New Pack…' }).count()) === 1 &&
      (await page.getByTestId('manage-stickers-dialog').getByText(/^Tip:/).count()) === 0,
    'with no packs, Manage Stickers shows a getting-started block and no tip'
  )
  await shot('02b-manage-get-started')
  await page.keyboard.press('Escape')
  await page.getByTestId('manage-stickers-dialog').waitFor({ state: 'detached' })

  // Add the pack: the card's preview opens the inspector, its button adds.
  await card.getByRole('button', { name: 'View Pack' }).click()
  await inspector.getByRole('button', { name: '🐵', exact: true }).waitFor({ timeout: 30_000 })
  await inspector.getByRole('button', { name: 'Add Sticker Pack' }).click()
  await inspector.waitFor({ state: 'detached', timeout: 30_000 })
  await card.getByRole('button', { name: 'Manage', exact: true }).waitFor({ timeout: 30_000 })
  await page.locator('.user-feedback', { hasText: 'Find it in the sticker tab' }).waitFor()
  expect((await card.textContent()).includes('Added ✓'), 'the toast says where the added pack is, the card says Added ✓ and offers Manage')
  const packs = async () => rpc('getStickerPacks', aliceId)
  expect(
    (await packs()).some(p => p.name === 'Cute Animals' && p.stickers.length === 8),
    'the pack was imported with all 8 stickers'
  )
  expect(
    (await packs())[0].stickers[0].path.includes('dc.db-blobs'),
    'pack stickers are blobs (so they are in backups)'
  )
  await shot('03-pack-added')

  await page.getByRole('button', { name: 'Emoji' }).last().click()
  await page.getByRole('tab', { name: 'Sticker', exact: true }).click()
  await page.locator('.sticker-pack .title', { hasText: 'Cute Animals' }).waitFor()
  const bar = page.locator('nav', { has: page.getByRole('button', { name: 'Manage Stickers' }) })
  await bar.getByRole('button', { name: 'Cute Animals' }).waitFor()
  expect(true, 'the sticker tab has a pack bar with a Manage button')
  await shot('04-picker-with-pack')

  // Manage Stickers.
  await page.getByRole('button', { name: 'Manage Stickers' }).click()
  const dialog = page.getByTestId('manage-stickers-dialog')
  await dialog.getByText('From Your Chats', { exact: true }).waitFor({ timeout: 30_000 })
  await shot('05-manage-dialog')
  // With packs, the sources start collapsed and a one-time tip shows.
  const sourceToggle = name => dialog.getByRole('button', { name, exact: true })
  expect(
    (await sourceToggle('From Your Chats').getAttribute('aria-expanded')) === 'false' &&
      (await sourceToggle('From Your Other Profiles').getAttribute('aria-expanded')) === 'false',
    'once there are packs, "From Your Chats" and "From Your Other Profiles" start collapsed'
  )
  const tip = dialog.getByText(/^Tip:/)
  await tip.waitFor()
  await dialog.getByRole('note').getByRole('button', { name: 'Close' }).click()
  await tip.waitFor({ state: 'detached' })
  expect(true, 'the gesture tip shows once and can be closed')
  await sourceToggle('From Your Chats').click()
  await sourceToggle('From Your Other Profiles').click()
  await dialog.getByText('Office Life').waitFor()

  // Find Sticker Packs is in the toolbar too, opening the bot list on top.
  await dialog.getByRole('button', { name: 'Find Sticker Packs' }).click()
  await page.getByTestId('public-bots-dialog').waitFor()
  await page.keyboard.press('Escape')
  await page.getByTestId('public-bots-dialog').waitFor({ state: 'detached' })
  expect(await dialog.isVisible(), 'Manage Stickers offers Find Sticker Packs, which returns to it')

  await dialog.getByRole('button', { name: 'New Pack' }).click()
  await page.locator('#sticker-pack-name').fill('Favorites')
  await page.getByRole('button', { name: 'OK' }).click()
  const favorites = dialog.getByTestId('sticker-pack').filter({ hasText: 'Favorites' })
  await favorites.waitFor()
  const animalsPack = dialog.getByTestId('sticker-pack').filter({ hasText: 'Cute Animals' })
  await animalsPack.locator('button[draggable]').first().dragTo(favorites)
  await until(
    async () => (await packs()).find(p => p.name === 'Favorites')?.stickers.length === 1,
    'the dragged sticker in Favorites'
  )
  expect(
    (await packs()).find(p => p.name === 'Cute Animals').stickers.length === 7,
    'dragging moved the sticker out of Cute Animals'
  )

  // Save Bob's single sticker from "From Your Chats".
  const recent = dialog.locator('section', { hasText: 'From Your Chats' })
  await recent.locator('button[draggable]').first().click()
  await page.getByRole('menuitem', { name: 'Add to Pack' }).click()
  await page.getByRole('menuitem', { name: 'Favorites' }).click()
  await until(
    async () => (await packs()).find(p => p.name === 'Favorites')?.stickers.length === 2,
    'the recent sticker in Favorites'
  )
  expect(true, 'a recently seen sticker was added to a pack')
  await dialog.getByText('From Your Chats', { exact: true }).waitFor({ state: 'detached' })
  expect(true, 'the saved sticker left "From Your Chats"')

  // Add the other profile's pack.
  await dialog.getByRole('button', { name: 'Add', exact: true }).click()
  await until(
    async () => (await packs()).find(p => p.name === 'Office Life')?.stickers.length === 4,
    'Office Life imported'
  )
  expect(true, "the other profile's pack was imported")
  await dialog.locator('section', { hasText: 'From Your Other Profiles' }).getByText('Added').waitFor()
  expect(true, 'an imported profile pack shows as Added')

  // An image dropped in from another app lands in the pack it is dropped on.
  const starB64 = await stickerWebp('⭐')
  await favorites.evaluate((el, b64) => {
    const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0))
    const dt = new DataTransfer()
    dt.items.add(new File([bytes], 'star.webp', { type: 'image/webp' }))
    el.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }))
  }, starB64)
  await until(
    async () => (await packs()).find(p => p.name === 'Favorites')?.stickers.length === 3,
    'the dropped file in Favorites'
  )
  expect(true, 'a file dropped from outside was added to the pack')

  // Touch: rest a finger on a sticker, drag it onto another pack.
  await animalsPack.locator('button[draggable]').first().evaluate(async (from, toSel) => {
    const to = document.querySelector(toSel).getBoundingClientRect()
    const a = from.getBoundingClientRect()
    const touch = (x, y) =>
      new Touch({ identifier: 1, target: from, clientX: x, clientY: y })
    const fire = (type, x, y, target = document) =>
      target.dispatchEvent(
        new TouchEvent(type, {
          bubbles: true,
          cancelable: true,
          touches: type === 'touchend' ? [] : [touch(x, y)],
          changedTouches: [touch(x, y)],
        })
      )
    const [x0, y0] = [a.x + a.width / 2, a.y + a.height / 2]
    const [x1, y1] = [to.x + to.width / 2, to.y + 20]
    fire('touchstart', x0, y0, from)
    await new Promise(r => setTimeout(r, 350))
    for (let i = 1; i <= 5; i++) {
      fire('touchmove', x0 + ((x1 - x0) * i) / 5, y0 + ((y1 - y0) * i) / 5)
      await new Promise(r => setTimeout(r, 30))
    }
    fire('touchend', x1, y1)
  }, '[data-testid="sticker-pack"][data-pack-id="' +
    (await packs()).find(p => p.name === 'Office Life').id + '"]')
  await until(
    async () => (await packs()).find(p => p.name === 'Office Life')?.stickers.length === 5,
    'the touch-dragged sticker in Office Life'
  )
  expect(
    (await packs()).find(p => p.name === 'Cute Animals').stickers.length === 6,
    'a touch drag moved a sticker between packs'
  )
  await page.waitForTimeout(500)
  await shot('06-manage-after-edits')

  // Manage Stickers usability: confirmations, drop labels, zips into packs,
  // reordering (drag and menu), collapsing, previews, inspector arrows.
  {
    const packIds = async () => (await packs()).map(p => p.name)
    const named = name => dialog.getByTestId('sticker-pack').filter({ hasText: name })
    const office = named('Office Life')
    const count = async name => (await packs()).find(p => p.name === name)?.stickers.length
    const officeCount = await count('Office Life')

    // Deleting one sticker asks first.
    await office.locator('[data-sticker-id]').first().click()
    await page.getByRole('menuitem', { name: 'Delete' }).click()
    const confirm = page.getByTestId('confirm-dialog')
    await confirm.getByText('Delete this sticker from "Office Life"?').waitFor()
    await confirm.getByTestId('cancel').click()
    await page.waitForTimeout(400)
    expect((await count('Office Life')) === officeCount, 'cancelling the delete confirmation keeps the sticker')
    await office.locator('[data-sticker-id]').first().click()
    await page.getByRole('menuitem', { name: 'Delete' }).click()
    await confirm.getByRole('button', { name: 'Delete', exact: true }).click()
    await until(async () => (await count('Office Life')) === officeCount - 1, 'the confirmed sticker delete')
    expect(true, 'deleting a sticker asks first, then deletes it')

    // Pack name dialog: labelled, OK only with a name.
    await dialog.getByRole('button', { name: 'New Pack…' }).click()
    await page.getByLabel('Pack name').waitFor()
    expect(await page.getByTestId('ok').isDisabled(), 'the pack name dialog has a label and OK waits for a name')
    await page.getByTestId('cancel').click()

    // A file drag over a pack says what will happen; leaving clears it.
    const dispatch = (loc, type, data = null, name = null) =>
      loc.evaluate(
        (el, [t, d, n]) => {
          const dt = new DataTransfer()
          if (d) dt.items.add(new File([Uint8Array.from(atob(d), c => c.charCodeAt(0))], n))
          el.dispatchEvent(new DragEvent(t, { dataTransfer: dt, bubbles: true, cancelable: true }))
        },
        [type, data, name]
      )
    await dispatch(office, 'dragover', await stickerWebp('🌧️'), 'x.webp')
    await dialog.getByText('Add to Office Life').waitFor()
    await dialog.getByText('Drop here to make a new pack').waitFor()
    await shot('12-drop-labels')
    await dispatch(office, 'dragleave')
    await dialog.getByText('Add to Office Life').waitFor({ state: 'detached' })
    expect(true, 'a file drag labels the pack and the new-pack zone, leaving clears both')

    // A zip dropped on a pack goes into it; on empty space it is a new pack.
    const webps = {} // the same bytes for the same emoji, so a re-drop is a duplicate
    const zipB64 = async (folder, emojis) => {
      const files = {}
      for (const [i, e] of emojis.entries()) files[`${folder}/${i + 1}+${e}.webp`] = Buffer.from((webps[e] ??= await stickerWebp(e)), 'base64')
      return b64(zipSync(files))
    }
    const packCount = (await packs()).length
    await dispatch(office, 'drop', await zipB64('Rainy', ['🌧️', '☔']), 'rainy.zip')
    await until(async () => (await count('Office Life')) === officeCount + 1, 'the zip stickers in Office Life')
    expect((await packs()).length === packCount, 'a zip dropped on a pack adds its stickers into that pack')
    await dialog.getByRole('status').waitFor({ state: 'detached' })

    // The same zip again, plus one: only the new sticker is added (and
    // reported), an emoji edited meanwhile stays.
    const rain = (await packs()).find(p => p.name === 'Office Life').stickers.find(s => s.emojis.includes('🌧️'))
    await rpc('setStickerEmojis', aliceId, rain.id, ['🌂'])
    await dispatch(office, 'drop', await zipB64('Rainy', ['🌧️', '☔', '❄️']), 'rainy.zip')
    await page.locator('.user-feedback', { hasText: 'Added 1 sticker to "Office Life"' }).waitFor({ timeout: 30_000 })
    await dialog.getByRole('status').waitFor({ state: 'detached' })
    expect((await count('Office Life')) === officeCount + 2, 'a zip dropped again on its pack adds only the sticker it lacked')
    expect(
      (await packs()).find(p => p.name === 'Office Life').stickers.find(s => s.id === rain.id).emojis.join('') === '🌂',
      "re-adding a zip keeps a sticker's hand-edited emojis"
    )
    const othersSection = dialog.locator('section', { hasText: 'From Your Other Profiles' })
    await dispatch(othersSection, 'drop', await zipB64('Weather', ['🌈']), 'weather.zip')
    await until(async () => (await count('Weather')) === 1, 'the zip dropped on empty space as a new pack')
    expect(true, 'a zip dropped beside the packs becomes a new pack')
    expect(
      /(^|\D)1 sticker(?!s)/.test(await named('Weather').textContent()),
      'a one-sticker pack says "1 sticker"'
    )

    // Reorder packs: the ⋯ menu, then dragging a pack by its handle.
    const order0 = await packIds()
    await office.getByRole('button', { name: 'More options' }).click()
    await page.getByRole('menuitem', { name: 'Add Images…' }).waitFor()
    expect(true, "Add Images… is in the pack's ⋯ menu")
    await page.getByRole('menuitem', { name: 'Move Up' }).click()
    const i = order0.indexOf('Office Life')
    await until(async () => (await packIds()).indexOf('Office Life') === i - 1, 'Office Life moved up')
    expect(true, '"Move Up" moves a pack up')
    // A pack drag hides every sticker grid, so the target moves once the
    // drag starts: start it, then aim where the pack is now (as a hand would).
    const handle = named('Favorites').getByRole('img', { name: 'Drag to reorder' })
    await handle.scrollIntoViewIfNeeded()
    const hb = await handle.boundingBox()
    await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2)
    await page.mouse.down()
    await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2 - 10, { steps: 3 })
    await page.waitForTimeout(300)
    const tb = await animalsPack.boundingBox()
    await page.mouse.move(tb.x + 40, tb.y + 4, { steps: 8 })
    await page.mouse.up()
    await until(async () => {
      const order = await packIds()
      return order.indexOf('Favorites') === order.indexOf('Cute Animals') - 1
    }, 'Favorites dragged above Cute Animals')
    expect(true, 'dragging a pack by its handle reorders the packs')

    // Reorder stickers: drag onto a sticker's left half, and "Move to Start".
    const animalIds = async () => (await packs()).find(p => p.name === 'Cute Animals').stickers.map(s => s.id)
    const [first, , third] = await animalIds()
    const last = (await animalIds()).at(-1)
    await animalsPack.locator(`[data-sticker-id="${last}"]`).dragTo(
      animalsPack.locator(`[data-sticker-id="${first}"]`),
      { targetPosition: { x: 4, y: 30 } }
    )
    await until(async () => (await animalIds())[0] === last, 'the last sticker dragged to the front')
    expect((await animalIds()).length === 6, 'dragging within a pack reorders its stickers')
    await animalsPack.locator(`[data-sticker-id="${third}"]`).click()
    await page.getByRole('menuitem', { name: 'Delete' }).waitFor()
    const menuNames = await page.getByRole('menuitem').evaluateAll(els => els.map(e => e.textContent.trim()))
    expect(
      JSON.stringify(menuNames) === JSON.stringify(['Edit Emojis…', 'Move to Pack', 'Copy to Pack', 'Reorder', 'Delete']),
      `the sticker menu reads Edit Emojis…, Move to Pack, Copy to Pack, Reorder, Delete (${menuNames})`
    )
    await page.getByRole('menuitem', { name: 'Reorder' }).click()
    await page.getByRole('menuitem', { name: 'Move to Start' }).click()
    await until(async () => (await animalIds())[0] === third, 'Move to Start')
    expect(true, '"Move to Start" moves a sticker to the front')

    // Same pack: a Ctrl-drop onto its own pack neither moves nor copies.
    await page.keyboard.down('Control')
    await animalsPack.locator('[data-sticker-id]').first().dragTo(animalsPack, { targetPosition: { x: 200, y: 12 } })
    await page.keyboard.up('Control')
    await page.waitForTimeout(700)
    expect((await animalIds()).length === 6, 'a sticker dropped on its own pack is not duplicated')

    // Collapse a pack; remembered.
    const toggle = animalsPack.getByRole('button', { name: /^Cute Animals/ })
    expect((await toggle.textContent()).includes('6 stickers'), 'the pack header counts the stickers under the name')
    await toggle.click()
    expect((await toggle.getAttribute('aria-expanded')) === 'false', 'a pack header collapses the pack')
    expect(
      (await animalsPack.locator('[data-sticker-id]').count()) === 0,
      "a collapsed pack's stickers are gone (not just clipped), out of the tab order"
    )
    expect(
      await page.evaluate(() => (localStorage.getItem('slothful-sticker-packs-collapsed') ?? '').includes(':')),
      'collapsed packs are remembered'
    )
    await shot('13-collapsed-pack')
    await toggle.click()

    // Other profiles' packs can be looked at before importing.
    const viewOffice = othersSection.getByRole('button', { name: 'View Pack: Office Life' })
    await viewOffice.click()
    expect((await viewOffice.getAttribute('aria-expanded')) === 'true', "an other profile's pack expands to show its stickers")
    await viewOffice.click()

    // Edit Emojis explains suggestions and the cap.
    await animalsPack.locator('[data-sticker-id]').first().click()
    await page.getByRole('menuitem', { name: 'Edit Emojis…' }).click()
    const emojiDialog = page.getByTestId('edit-sticker-emojis')
    await emojiDialog.getByText('Settings → Experimental').waitFor()
    expect((await emojiDialog.textContent()).includes('of 16 emojis'), 'Edit Emojis explains suggestions and shows the cap')
    await emojiDialog.getByTestId('cancel').click()

    // Inspector: ←/→ step through the pinned preview; then the card's Manage.
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached' })
    await card.locator('button').first().click() // the preview grid
    await inspector.getByRole('button', { name: '🐼', exact: true }).focus()
    await page.keyboard.press('Enter')
    await page.keyboard.press('ArrowRight')
    expect((await big.textContent()).includes('🐨'), '→ moves the pinned preview to the next sticker')
    await page.keyboard.press('ArrowLeft')
    await page.keyboard.press('ArrowLeft')
    expect((await big.textContent()).includes('🦊'), '← moves it back')
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    await inspector.waitFor({ state: 'detached' })
    // a short window, so the list must scroll to reach the pack
    await page.setViewportSize({ width: 1100, height: 420 })
    await card.scrollIntoViewIfNeeded()
    await card.getByRole('button', { name: 'Manage', exact: true }).click()
    await dialog.waitFor()
    await until(
      () =>
        animalsPack.evaluate(el => {
          const main = el.closest('main')
          const r = el.getBoundingClientRect()
          const m = main.getBoundingClientRect()
          return main.scrollTop > 0 && r.top >= m.top - 1 && r.top < m.bottom - 40
        }),
      'Manage Stickers scrolled to Cute Animals'
    )
    expect(true, "the card's Manage button opens Manage Stickers scrolled to that pack")
    await page.setViewportSize({ width: 1100, height: 800 })
  }

  // Export a pack: the zip is a pack again.
  await animalsPack.getByRole('button', { name: 'More options' }).click()
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('menuitem', { name: 'Export as .zip' }).click(),
  ])
  const exported = unzipSync(new Uint8Array(await readFile(await download.path())))
  const names = Object.keys(exported)
  expect(download.suggestedFilename() === 'Cute Animals.zip', 'export is named after the pack')
  expect(
    names.length === 6 && names.every(n => /^Cute Animals\/\d+\+\S+\.webp$/u.test(n)),
    'export holds the 6 remaining stickers in one folder, emojis in the names'
  )
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'detached' })

  // In the sticker tab, a sticker dropped on a pack's icon moves there.
  await page.getByRole('button', { name: 'Emoji' }).last().click()
  await page.getByRole('tab', { name: 'Sticker', exact: true }).click()
  await page.locator('.sticker-pack', { hasText: 'Cute Animals' }).locator('button.sticker').first()
    .dragTo(bar.getByRole('button', { name: 'Favorites' }))
  await until(
    async () => (await packs()).find(p => p.name === 'Favorites')?.stickers.length === 4,
    'the sticker dropped on the Favorites icon'
  )
  expect(true, "dropping a sticker on a pack's icon in the bar moves it")
  await bar.getByRole('button', { name: 'Office Life' }).click()
  await page.waitForTimeout(400)
  expect(
    (await bar.getByRole('button', { name: 'Office Life' }).getAttribute('aria-current')) === 'true',
    'clicking a pack icon scrolls there and marks it'
  )
  await shot('08-picker-bar')
  await page.keyboard.press('Escape')

  // Sticker suggestions (experimental, off by default): a lone emoji in the
  // composer offers the pack stickers tagged with it (🐱 from the zip's names).
  const settingOn = () =>
    page.evaluate(async () => (await window.exp.runtime.getDesktopSettings()).experimentalStickerSuggestions)
  expect(!(await settingOn()), 'sticker suggestions are off by default')
  await page.getByTestId('open-settings-button').click()
  await page.getByText('Experimental Features').click()
  await page.getByText(/^Sticker suggestions/).click()
  await until(settingOn, 'the sticker suggestions setting on')
  await page.keyboard.press('Escape')
  await page.locator('.chat-list-item', { hasText: 'Bob Martinez' }).first().click()
  const input = page.locator('#composer-textarea-non-edit')
  const suggestions = page.getByTestId('sticker-suggestions')
  const lastMsg = async () => {
    const ids = await rpc('getMessageIds', aliceId, chatAtAlice, false, false)
    return rpc('getMessage', aliceId, ids[ids.length - 1])
  }
  const before = await lastMsg()
  await input.fill('🐱')
  await suggestions.getByRole('option').first().waitFor()
  await shot('09-sticker-suggestions')
  await suggestions.getByRole('option').first().click()
  await until(async () => (await lastMsg()).id !== before.id, 'the suggested sticker sent')
  const sent = await lastMsg()
  expect(sent.viewType === 'Sticker' && sent.fromId === 1, 'tapping a suggestion sends that sticker')
  await until(async () => (await input.inputValue()) === '', 'the composer cleared')
  expect((await suggestions.count()) === 0, 'the input is empty and the strip gone after sending')

  // Keyboard: focus stays in the input; ↑ selects, Esc/↓ go back, Tab or Enter send.
  const option = suggestions.getByRole('option').first()
  const selectedNow = async () => (await option.getAttribute('aria-selected')) === 'true'
  await input.fill('🐱')
  await option.waitFor()
  expect(!(await selectedNow()), 'nothing is selected at first')
  await input.press('ArrowUp')
  expect(
    (await selectedNow()) &&
      (await input.getAttribute('aria-activedescendant')) === (await option.getAttribute('id')),
    '↑ selects the first sticker, the input points screen readers at it'
  )
  await input.press('ArrowRight') // wraps around (one match here)
  expect(await selectedNow(), '→ keeps a selection (wrapping)')
  await input.press('Escape')
  expect(
    !(await selectedNow()) && (await suggestions.count()) === 1 && (await input.inputValue()) === '🐱',
    'Esc goes back to the input and keeps the strip and the text'
  )
  await input.press('ArrowUp')
  await input.press('ArrowDown')
  expect(!(await selectedNow()), '↓ goes back to the input')
  await input.press('ArrowUp')
  await shot('10-suggestion-keyboard')
  const beforeTab = await lastMsg()
  await input.press('Tab')
  await until(async () => (await lastMsg()).id !== beforeTab.id, 'Tab to send the selected sticker')
  expect((await lastMsg()).viewType === 'Sticker', 'Tab sends the selected sticker')
  await until(async () => (await input.inputValue()) === '', 'the composer cleared after Tab')
  expect(
    await page.evaluate(() => document.activeElement?.id === 'composer-textarea-non-edit'),
    'the input keeps focus'
  )
  await input.fill('🐱')
  await option.waitFor()
  await input.press('ArrowUp')
  const beforeEnter = await lastMsg()
  await input.press('Enter')
  await until(async () => (await lastMsg()).id !== beforeEnter.id, 'Enter to send the selected sticker')
  expect(
    (await lastMsg()).viewType === 'Sticker' && (await input.inputValue()) === '',
    'Enter sends the selected sticker and clears the input'
  )
  const afterEnter = await lastMsg()
  await input.fill('🐱')
  await option.waitFor()
  await input.press('ArrowUp')
  await input.pressSequentially('x')
  await page.waitForTimeout(500)
  expect(
    (await input.inputValue()) === '🐱x' && (await lastMsg()).id === afterEnter.id,
    'typing while a sticker is selected just types'
  )
  await input.fill('')

  await input.fill('hello 🐱')
  await page.waitForTimeout(700)
  expect((await suggestions.count()) === 0, 'no suggestions for an emoji inside text')

  const beforeTyping = await lastMsg()
  await input.fill('🐱')
  await suggestions.getByRole('option').first().waitFor()
  await input.press('End')
  await input.pressSequentially('x')
  await suggestions.getByRole('option').first().click({ timeout: 1000 }).catch(() => {})
  await suggestions.waitFor({ state: 'detached' })
  await page.waitForTimeout(700)
  expect(
    (await lastMsg()).id === beforeTyping.id && (await input.inputValue()) === '🐱x',
    'once more text is typed the strip is gone and nothing is sent or cleared'
  )
  await input.fill('')

  // Picker: reopens on the last tab, "Recently Used" first, named buttons;
  // "Add to Sticker Collection" says where the sticker went.
  await page.getByRole('button', { name: 'Emoji' }).last().click()
  const stickerTab = page.getByRole('tab', { name: 'Sticker', exact: true })
  await stickerTab.waitFor()
  expect((await stickerTab.getAttribute('aria-selected')) === 'true', 'the picker reopens on the Sticker tab')
  const firstSection = page.locator('.sticker-picker .sticker-pack').first()
  await firstSection.locator('.title', { hasText: 'Recently Used' }).waitFor()
  await bar.getByRole('button', { name: 'Recently Used' }).waitFor()
  expect(true, 'stickers sent from suggestions show under "Recently Used", first, with a bar icon')
  const recentLabel = await firstSection.locator('button.sticker').first().getAttribute('aria-label')
  expect(
    recentLabel.startsWith('Sticker ') && recentLabel.includes('🐱'),
    'picker stickers are named "Sticker" plus their emojis'
  )
  const officeFirst = page
    .locator('.sticker-picker .sticker-pack', { has: page.locator('.title', { hasText: 'Office Life' }) })
    .locator('button.sticker')
    .first()
  const officeSrc = await officeFirst.locator('img').getAttribute('src')
  const beforePick = await lastMsg()
  await officeFirst.click()
  await until(async () => (await lastMsg()).id !== beforePick.id, 'the picked sticker sent')
  await page.locator('.emoji-sticker-picker').waitFor({ state: 'detached' })
  expect(true, 'sending from the picker closes it')
  await page.getByRole('button', { name: 'Emoji' }).last().click()
  await until(
    async () => (await firstSection.locator('button.sticker img').first().getAttribute('src')) === officeSrc,
    'the picked sticker first in Recently Used'
  )
  expect(true, 'a sticker sent from the picker leads "Recently Used"')
  await shot('11-picker-recent')
  // A recent sticker is a shortcut: its menu drops it from the row only.
  const stickerCount = async () => (await packs()).reduce((n, p) => n + p.stickers.length, 0)
  const countBeforeUnrecent = await stickerCount()
  await firstSection.locator('button.sticker').first().click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Remove from Recents' }).waitFor()
  expect(
    (await page.getByRole('menuitem', { name: 'Delete', exact: true }).count()) === 0,
    'a "Recently Used" sticker offers "Remove from Recents", not "Delete"'
  )
  await page.getByRole('menuitem', { name: 'Remove from Recents' }).click()
  const recentSection = page.locator('.sticker-picker .sticker-pack', {
    has: page.locator('.title', { hasText: 'Recently Used' }),
  })
  await until(
    async () => (await recentSection.locator(`img[src="${officeSrc}"]`).count()) === 0,
    'the sticker gone from Recently Used'
  )
  expect(
    (await stickerCount()) === countBeforeUnrecent &&
      (await officeFirst.locator('img').getAttribute('src')) === officeSrc,
    '"Remove from Recents" leaves the sticker in its pack'
  )
  await page.keyboard.press('Escape')
  await page.locator('.message img.sticker').last().click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Add to Sticker Collection' }).click()
  await page.locator('.user-feedback.success', { hasText: 'Added to Saved' }).waitFor({ timeout: 30_000 })
  expect(true, '"Add to Sticker Collection" confirms the pack it went to')

  // Backup export mentions the packs.
  await page.getByTestId('open-settings-button').click()
  await page.getByRole('button', { name: 'Chats' }).click()
  await page.getByRole('button', { name: 'Export Backup' }).click()
  await page.getByText('Other Delta Chat apps').waitFor({ timeout: 30_000 })
  expect(true, 'backup export warns that other apps lose sticker packs')
  await shot('07-backup-note')

  console.log('PASS: sticker packs work as expected')
} catch (err) {
  failed = true
  console.error('FAIL:', err)
  await page.screenshot({ path: `${SHOTS}/failure.png` }).catch(() => {})
} finally {
  clearTimeout(watchdog)
  await browser.close().catch(() => {})
  mock.close()
  cleanup()
}
process.exit(failed ? 1 : 0)

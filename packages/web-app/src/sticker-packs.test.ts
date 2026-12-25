// Self-check: a zip imported into an existing pack. Run: node src/sticker-packs.test.ts
import { strict as assert } from 'node:assert'
import { zipSync } from 'fflate'
;(globalThis as any).window = globalThis
const { initStickerPacks } = await import('./sticker-packs.ts')

// a fake core: stickers deduped by file content, like INSERT OR IGNORE
const stickers: { id: number; key: string; emojis: string[] }[] = []
const temp = new Map<string, Uint8Array>()
const rpc = {
  getStickerPacks: async () => [
    { id: 1, name: 'Mine', stickers: stickers.map(s => ({ id: s.id, path: s.key, emojis: s.emojis })) },
  ],
  createStickerPack: async () => 2,
  deleteStickerPack: async () => {},
  addStickerFromFile: async (_a: number, _p: number, path: string) => {
    const key = new TextDecoder().decode(temp.get(path))
    const s = stickers.find(s => s.key === key)
    if (s) return s.id
    stickers.push({ id: stickers.length + 1, key, emojis: [] })
    return stickers.length
  },
  setStickerEmojis: async (_a: number, id: number, emojis: string[]) => {
    stickers.find(s => s.id === id)!.emojis = emojis
  },
}
const fs = {
  read: async () => zip,
  stage: async (name: string, data: Uint8Array) => (temp.set(name, data), name),
  unstage: async () => {},
  stageFile: async () => '',
  save: async () => {},
}
// RIFF....WEBP, so the magic bytes pass
const webp = (tag: string) => new TextEncoder().encode(`RIFF0000WEBP${tag}`)
let zip = zipSync({ 'P/1+🐱.webp': webp('cat') })
initStickerPacks(() => rpc, fs)
const api = (globalThis as any).__slothfulStickers

let r = await api.importZip(0, 'x', 'p.zip', { intoPackId: 1 })
assert.equal(r.added, 1)
assert.deepEqual(stickers[0].emojis, ['🐱'])

stickers[0].emojis = ['😺'] // the user edits it
zip = zipSync({ 'P/1+🐱.webp': webp('cat'), 'P/2+🐶.webp': webp('dog') })
r = await api.importZip(0, 'x', 'p.zip', { intoPackId: 1 })
assert.equal(r.added, 1, 'only the new sticker counts as added')
assert.equal(r.skipped, 0, 'one already there is not skipped either')
assert.deepEqual(stickers[0].emojis, ['😺'], 'the edited emojis stay')
assert.deepEqual(stickers[1].emojis, ['🐶'])
console.log('sticker-packs ok')

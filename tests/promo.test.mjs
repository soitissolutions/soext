import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import zlib from 'node:zlib'

import {
  buildPromoScreenshots,
  createPromoPreviewServer,
  listPromoJobs,
  loadPromoConfig,
  stripPngAlpha,
} from '../index.mjs'

let root

function write(file, value) {
  const absolute = path.join(root, file)
  fs.mkdirSync(path.dirname(absolute), { recursive: true })
  fs.writeFileSync(absolute, typeof value == 'string' ? value : JSON.stringify(value, null, 2))
}

function makeRgbaPng(width, height, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const crcTable = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    crcTable[n] = c >>> 0
  }
  const chunk = (type, data) => {
    const out = Buffer.alloc(12 + data.length)
    out.writeUInt32BE(data.length, 0)
    out.write(type, 4, 4, 'ascii')
    data.copy(out, 8)
    let c = 0xffffffff
    for (let i = 4; i < 8 + data.length; i++) c = crcTable[(c ^ out[i]) & 0xff] ^ (c >>> 8)
    out.writeUInt32BE((c ^ 0xffffffff) >>> 0, 8 + data.length)
    return out
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6 // RGBA
  const raw = Buffer.alloc(height * (width * 4 + 1))
  for (let y = 0; y < height; y++) {
    const row = y * (width * 4 + 1)
    raw[row] = 0
    for (let x = 0; x < width; x++) {
      const i = row + 1 + x * 4
      raw[i] = rgba[0]
      raw[i + 1] = rgba[1]
      raw[i + 2] = rgba[2]
      raw[i + 3] = rgba[3]
    }
  }
  return Buffer.concat([
    sig,
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'soext-promo-'))
  write('translations.json', {
    subsTitle: { en: 'Better Subscriptions', ja: '登録チャンネルを快適に' },
    subsSubtitle: { en: 'Hide watched videos', ja: '視聴済み動画を非表示' },
  })
  fs.mkdirSync(path.join(root, 'raw'), { recursive: true })
  fs.writeFileSync(path.join(root, 'raw/subs-en.png'), makeRgbaPng(4, 4, [20, 40, 60, 255]))
  fs.writeFileSync(path.join(root, 'raw/subs-ja.png'), makeRgbaPng(4, 4, [20, 40, 60, 255]))
  write('promo.json', {
    translations: 'translations.json',
    locales: ['en', 'ja'],
    targets: {
      iphone: {
        width: 1284,
        height: 2778,
        output: 'out/{locale}/iPhone-{shot}-{locale}.png',
        presets: {
          urlMask: { type: 'fill', x: 10, y: 20, width: 100, height: 30, color: '#ffffff' },
        },
        shots: [
          {
            id: 'Subs',
            title: 'subsTitle',
            subtitle: 'subsSubtitle',
            image: 'raw/subs-{locale}.png',
            masks: ['urlMask'],
          },
        ],
      },
    },
  })
})

afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

test('loadPromoConfig and listPromoJobs resolve translations, presets, and outputs', () => {
  const config = loadPromoConfig({ root })
  const jobs = listPromoJobs(config)
  assert.equal(jobs.length, 2)
  assert.equal(jobs[0].title, 'Better Subscriptions')
  assert.equal(jobs[1].title, '登録チャンネルを快適に')
  assert.equal(jobs[0].masks.length, 1)
  assert.equal(jobs[0].masks[0].color, '#ffffff')
  assert.equal(jobs[0].output, path.join(root, 'out/en/iPhone-Subs-en.png'))
  assert.equal(jobs[1].output, path.join(root, 'out/ja/iPhone-Subs-ja.png'))
  assert.equal(listPromoJobs(config, { locale: 'ja' }).length, 1)
})

test('preview server serves gallery, render markup, and assets while blocking traversal', async () => {
  const server = createPromoPreviewServer({ root })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = `http://127.0.0.1:${server.address().port}`
  try {
    const gallery = await fetch(origin)
    assert.equal(gallery.status, 200)
    const galleryHtml = await gallery.text()
    assert.match(galleryHtml, /soext promo preview/)
    assert.match(galleryHtml, /\/render\/iphone\/ja\/Subs/)

    const render = await fetch(`${origin}/render/iphone/ja/Subs`)
    assert.equal(render.status, 200)
    const renderHtml = await render.text()
    assert.match(renderHtml, /登録チャンネルを快適に/)
    assert.match(renderHtml, /\/asset\/raw\/subs-ja\.png/)

    const asset = await fetch(`${origin}/asset/raw/subs-en.png`)
    assert.equal(asset.status, 200)
    assert.equal(asset.headers.get('content-type'), 'image/png')

    assert.equal((await fetch(`${origin}/asset/%2e%2e/package.json`)).status, 404)
    assert.equal((await fetch(`${origin}/render/iphone/fr/Subs`)).status, 404)
  } finally {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
})

test('buildPromoScreenshots dry-run lists planned outputs and rejects missing raw images', async () => {
  const outputs = await buildPromoScreenshots({ root, dryRun: true })
  assert.equal(outputs.length, 2)
  assert.equal(fs.existsSync(outputs[0]), false)

  fs.rmSync(path.join(root, 'raw/subs-ja.png'))
  await assert.rejects(
    buildPromoScreenshots({ root, dryRun: true }),
    /Missing raw screenshot files/,
  )
})

test('stripPngAlpha converts 8-bit RGBA PNG into opaque RGB PNG (color type 2)', () => {
  const rgba = makeRgbaPng(2, 2, [100, 150, 200, 128])
  assert.equal(rgba[25], 6) // IHDR colorType byte
  const rgb = stripPngAlpha(rgba)
  assert.equal(rgb[25], 2) // RGB, no alpha
  // Calling again on RGB returns unchanged
  assert.equal(stripPngAlpha(rgb), rgb)
})

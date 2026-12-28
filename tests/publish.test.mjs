import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'

import { buildFirefoxReleaseNotes, parseReleaseNotes, publish } from '../index.mjs'
import { loadRawCredentials } from '../publish.mjs'

let root
let credsPath
let project
let rsaKeyPem

function write(file, value) {
  const absolute = path.join(root, file)
  fs.mkdirSync(path.dirname(absolute), { recursive: true })
  fs.writeFileSync(absolute, typeof value == 'string' ? value : JSON.stringify(value, null, 2))
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'soext-publish-'))
  credsPath = path.join(root, 'creds', 'credentials.json')
  const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  rsaKeyPem = rsa.privateKey.export({ type: 'pkcs8', format: 'pem' })

  const serviceAccountPath = path.join(root, 'creds', 'cws.json')
  fs.mkdirSync(path.dirname(credsPath), { recursive: true })
  fs.writeFileSync(
    serviceAccountPath,
    JSON.stringify({
      client_email: 'pub@example.iam.gserviceaccount.com',
      private_key: rsaKeyPem,
    }),
  )
  fs.writeFileSync(
    credsPath,
    JSON.stringify({
      firefox: { apiKey: 'user:123', apiSecret: 'amo-secret' },
      chrome: { publisherId: 'pub-id', serviceAccountKeyPath: 'cws.json' },
      edge: { clientId: 'edge-client', apiKey: 'edge-key' },
    }),
    { mode: 0o600 },
  )

  project = {
    root,
    config: {
      archiveName: 'demo_ext',
      files: ['manifest.json', 'browser_action.html', 'options.html', 'content.js'],
      publish: {
        chrome: { extensionId: 'chrome-ext-id' },
        edge: { productId: 'edge-prod-id' },
      },
    },
  }
  write('manifest.mv3.json', {
    manifest_version: 3,
    name: 'Demo',
    version: '2.1.0',
    action: { default_popup: 'browser_action.html' },
  })
  write('manifest.firefox.json', {
    browser_specific_settings: { gecko: { id: 'demo@example.com' } },
  })
  write('options.html', '<body>Demo</body>')
  write('content.js', 'console.log("ok")')
  write(
    'RELEASE_NOTES.md',
    '# 2.1.0\n\n## en\n- Fixed bug\n\n## ja\n- バグを修正\n\n## edge-notes\nPlain reviewer note\n',
  )
})

afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

test('parseReleaseNotes parses version, locales, and edge-notes and rejects malformed input', () => {
  const parsed = parseReleaseNotes(
    '# v2.1.0\n\n## en\n- Line 1\n- Line 2\n\n## ja\n- 修正\n\n## edge-notes\nUpdated manifest\n',
    { expectedVersion: '2.1.0' },
  )
  assert.equal(parsed.version, '2.1.0')
  assert.deepEqual(parsed.locales, { en: '- Line 1\n- Line 2', ja: '- 修正' })
  assert.equal(parsed.edgeNotes, 'Updated manifest')
  assert.deepEqual(buildFirefoxReleaseNotes(parsed.locales), {
    'en-US': '- Line 1\n- Line 2',
    ja: '- 修正',
  })

  assert.throws(
    () => parseReleaseNotes('# 2.0.0\n\n## en\nHi\n', { expectedVersion: '2.1.0' }),
    /mismatch/,
  )
  assert.throws(() => parseReleaseNotes('## en\nHi\n'), /start with a "# <version>"/)
  assert.throws(
    () => parseReleaseNotes('# 2.1.0\n\n## invalid heading!\nHi\n'),
    /Invalid release notes/,
  )
  assert.throws(() => parseReleaseNotes('# 2.1.0\n\n## en-US\nHi\n\n## en-us\nDup\n'), /Duplicate/)
  assert.throws(() => parseReleaseNotes('# 2.1.0\n\n## en\n\n'), /empty/)
  assert.throws(() => parseReleaseNotes('# 2.1.0\n\n## edge-notes\nUse <script>;\n'), /WAF/)
})

test('loadRawCredentials warns on loose permissions on POSIX and honors env overrides', () => {
  fs.chmodSync(credsPath, 0o644)
  const warnings = []
  const raw = loadRawCredentials({
    credentialsPath: credsPath,
    warn: (message) => warnings.push(message),
  })
  if (process.platform != 'win32') {
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /chmod 600/)
  }
  assert.equal(raw.data.firefox.apiKey, 'user:123')
})

test('publish dry-run validates config, credentials and notes without building or calling network', async () => {
  let fetched = false
  const logs = []
  const result = await publish(project, {
    dryRun: true,
    credentialsPath: credsPath,
    fetch: async () => {
      fetched = true
      throw new Error('Should not fetch during dry-run')
    },
    log: (line) => logs.push(line),
    warn: () => {},
  })
  assert.equal(fetched, false)
  assert.equal(result.dryRun, true)
  assert.deepEqual(result.stores, ['firefox', 'chrome', 'edge'])
  assert.equal(fs.existsSync(path.join(root, 'dist')), false)
  assert.ok(logs.some((line) => line.includes('would build')))
})

test('publish auto-builds missing ZIPs and submits to Firefox, Chrome, and Edge', async () => {
  const calledUrls = []
  const fakeFetch = async (url) => {
    calledUrls.push(url)
    if (url.includes('addons.mozilla.org/api/v5/addons/upload/')) {
      return new Response(JSON.stringify({ uuid: 'amo-1', processed: true, valid: true }), {
        status: 201,
      })
    }
    if (url.includes('addons.mozilla.org/api/v5/addons/addon/')) {
      return new Response(JSON.stringify({ id: 77, version: '2.1.0' }), { status: 201 })
    }
    if (url.includes('oauth2.googleapis.com/token')) {
      return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 })
    }
    if (url.includes('chromewebstore.googleapis.com/upload/v2/')) {
      return new Response(JSON.stringify({ uploadState: 'SUCCEEDED', crxVersion: '2.1.0' }), {
        status: 200,
      })
    }
    if (url.includes('chromewebstore.googleapis.com/v2/')) {
      return new Response(JSON.stringify({ state: 'PENDING_REVIEW' }), { status: 200 })
    }
    if (url.endsWith('/submissions/draft/package')) {
      return new Response(null, { status: 202, headers: { location: 'edge-up-1' } })
    }
    if (url.endsWith('/submissions/draft/package/operations/edge-up-1')) {
      return new Response(JSON.stringify({ status: 'Succeeded' }), { status: 200 })
    }
    if (url.endsWith('/submissions')) {
      return new Response(null, { status: 202, headers: { location: 'edge-sub-1' } })
    }
    if (url.endsWith('/submissions/operations/edge-sub-1')) {
      return new Response(JSON.stringify({ status: 'Succeeded' }), { status: 200 })
    }
    throw new Error(`Unexpected URL: ${url}`)
  }

  const result = await publish(project, {
    credentialsPath: credsPath,
    fetch: fakeFetch,
    sleep: async () => {},
    log: () => {},
    warn: () => {},
  })
  assert.equal(fs.existsSync(path.join(root, 'dist/demo_ext-2.1.0.mv2.zip')), true)
  assert.equal(fs.existsSync(path.join(root, 'dist/demo_ext-2.1.0.mv3.zip')), true)
  assert.equal(result.results.firefox.status, 'submitted')
  assert.equal(result.results.chrome.status, 'submitted')
  assert.equal(result.results.edge.status, 'submitted')
  assert.ok(calledUrls.some((url) => url.includes('addons.mozilla.org')))
  assert.ok(calledUrls.some((url) => url.includes('chromewebstore.googleapis.com')))
  assert.ok(calledUrls.some((url) => url.includes('api.addons.microsoftedge.microsoft.com')))
})

test('publish isolates per-store failures and reports all outcomes', async () => {
  const fakeFetch = async (url) => {
    if (url.includes('addons.mozilla.org')) {
      return new Response(JSON.stringify({ detail: 'Invalid token' }), { status: 401 })
    }
    if (url.includes('oauth2.googleapis.com/token')) {
      return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 })
    }
    if (url.includes('chromewebstore.googleapis.com/upload/v2/')) {
      return new Response(JSON.stringify({ uploadState: 'SUCCEEDED' }), { status: 200 })
    }
    if (url.includes('chromewebstore.googleapis.com/v2/')) {
      return new Response(JSON.stringify({ state: 'PENDING_REVIEW' }), { status: 200 })
    }
    throw new Error(`Unexpected URL: ${url}`)
  }

  const originalError = console.error
  console.error = () => {}
  try {
    await assert.rejects(
      publish(project, {
        stores: ['firefox', 'chrome'],
        credentialsPath: credsPath,
        fetch: fakeFetch,
        sleep: async () => {},
        log: () => {},
        warn: () => {},
      }),
      /Publish failed for 1 store\(s\):\nfirefox:/,
    )
  } finally {
    console.error = originalError
  }
})

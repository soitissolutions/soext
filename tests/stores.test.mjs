import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, mock, test } from 'node:test'

import { publishApple, resolveAppleLocaleNote } from '../stores/apple.mjs'
import { publishChrome } from '../stores/chrome.mjs'
import { publishEdge } from '../stores/edge.mjs'
import { publishFirefox } from '../stores/firefox.mjs'
import { signEs256Jwt, signHs256Jwt, signRs256Jwt } from '../stores/jwt.mjs'

let tempDir
let zipPath

function jsonResponse(body, { status = 200, headers = {} } = {}) {
  return new Response(body == null ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soext-stores-'))
  zipPath = path.join(tempDir, 'extension-1.2.3.zip')
  fs.writeFileSync(zipPath, Buffer.from('PK\x03\x04fakezip'))
})

afterEach(() => {
  mock.restoreAll()
  fs.rmSync(tempDir, { recursive: true, force: true })
})

test('JWT helpers produce valid HS256, RS256, and ES256 (IEEE P1363) tokens', () => {
  const hs = signHs256Jwt({ iss: 'amo-user', iat: 100, exp: 160 }, 'secret-key')
  const [h1, p1, s1] = hs.split('.')
  assert.equal(JSON.parse(Buffer.from(h1, 'base64url').toString()).alg, 'HS256')
  assert.equal(
    s1,
    crypto.createHmac('sha256', 'secret-key').update(`${h1}.${p1}`).digest('base64url'),
  )

  const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  const rs = signRs256Jwt(
    { iss: 'svc@example.iam.gserviceaccount.com' },
    rsa.privateKey.export({ type: 'pkcs8', format: 'pem' }),
  )
  const [h2, p2, s2] = rs.split('.')
  assert.equal(
    crypto.verify(
      'RSA-SHA256',
      Buffer.from(`${h2}.${p2}`),
      rsa.publicKey,
      Buffer.from(s2, 'base64url'),
    ),
    true,
  )

  const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const es = signEs256Jwt(
    { iss: 'issuer-id', aud: 'appstoreconnect-v1' },
    ec.privateKey.export({ type: 'pkcs8', format: 'pem' }),
    'KEY1234567',
  )
  const [h3, p3, s3] = es.split('.')
  const esHeader = JSON.parse(Buffer.from(h3, 'base64url').toString())
  assert.deepEqual(esHeader, { alg: 'ES256', kid: 'KEY1234567', typ: 'JWT' })
  const sigBytes = Buffer.from(s3, 'base64url')
  assert.equal(sigBytes.length, 64)
  assert.equal(
    crypto.verify(
      'sha256',
      Buffer.from(`${h3}.${p3}`),
      { key: ec.publicKey, dsaEncoding: 'ieee-p1363' },
      sigBytes,
    ),
    true,
  )
})

test('publishFirefox uploads, polls validation, and submits localized release_notes (or stops in draft)', async () => {
  const requests = []
  let pollCount = 0
  const fakeFetch = async (url, init = {}) => {
    requests.push({ url, method: init.method ?? 'GET', headers: init.headers, body: init.body })
    if (url.endsWith('/addons/upload/')) {
      return jsonResponse({ uuid: 'upload-123', processed: false, valid: false }, { status: 201 })
    }
    if (url.endsWith('/addons/upload/upload-123/')) {
      pollCount += 1
      return jsonResponse({ uuid: 'upload-123', processed: pollCount >= 2, valid: pollCount >= 2 })
    }
    if (url.includes('/versions/')) {
      return jsonResponse({ id: 999, version: '1.2.3' }, { status: 201 })
    }
    throw new Error(`Unexpected URL: ${url}`)
  }

  const submitted = await publishFirefox({
    addonId: 'ext@example.com',
    zipPath,
    releaseNotes: { 'en-US': 'Fixed bugs', ja: 'バグを修正' },
    credentials: { apiKey: 'user:1', apiSecret: 'sec' },
    fetch: fakeFetch,
    sleep: async () => {},
    log: () => {},
  })
  assert.equal(submitted.status, 'submitted')
  assert.equal(submitted.versionId, 999)
  const versionReq = requests.at(-1)
  assert.match(versionReq.url, /addons\/addon\/ext%40example\.com\/versions\/$/)
  assert.deepEqual(JSON.parse(versionReq.body), {
    upload: 'upload-123',
    release_notes: { 'en-US': 'Fixed bugs', ja: 'バグを修正' },
  })

  // Draft mode validates upload without creating a version
  requests.length = 0
  pollCount = 0
  const drafted = await publishFirefox({
    addonId: 'ext@example.com',
    zipPath,
    credentials: { apiKey: 'user:1', apiSecret: 'sec' },
    draft: true,
    fetch: fakeFetch,
    sleep: async () => {},
    log: () => {},
  })
  assert.equal(drafted.status, 'draft')
  assert.equal(
    requests.some((req) => req.url.includes('/versions/')),
    false,
  )
})

test('publishChrome exchanges service account token, polls async upload, and publishes', async () => {
  const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  const serviceAccount = {
    client_email: 'publisher@example.iam.gserviceaccount.com',
    private_key: rsa.privateKey.export({ type: 'pkcs8', format: 'pem' }),
  }
  const requests = []
  let statusPolls = 0
  const fakeFetch = async (url, init = {}) => {
    requests.push({ url, method: init.method ?? 'GET', body: init.body })
    if (url.includes('oauth2.googleapis.com/token')) {
      return jsonResponse({ access_token: 'google-token-abc' })
    }
    if (url.includes(':upload')) {
      return jsonResponse({ uploadState: 'IN_PROGRESS', crxVersion: '1.2.3' })
    }
    if (url.includes(':fetchStatus')) {
      statusPolls += 1
      return jsonResponse({
        lastAsyncUploadState: statusPolls >= 2 ? 'SUCCEEDED' : 'IN_PROGRESS',
      })
    }
    if (url.includes(':publish')) {
      return jsonResponse({ state: 'PENDING_REVIEW' })
    }
    throw new Error(`Unexpected URL: ${url}`)
  }

  const result = await publishChrome({
    publisherId: 'pub-1',
    extensionId: 'ext-1',
    zipPath,
    credentials: { serviceAccount },
    fetch: fakeFetch,
    sleep: async () => {},
    log: () => {},
  })
  assert.equal(result.status, 'submitted')
  assert.equal(result.state, 'PENDING_REVIEW')
  assert.deepEqual(JSON.parse(requests.at(-1).body), { publishType: 'DEFAULT_PUBLISH' })

  // Draft stops after upload succeeds
  requests.length = 0
  statusPolls = 0
  const draftResult = await publishChrome({
    publisherId: 'pub-1',
    extensionId: 'ext-1',
    zipPath,
    credentials: { serviceAccount },
    draft: true,
    fetch: fakeFetch,
    sleep: async () => {},
    log: () => {},
  })
  assert.equal(draftResult.status, 'draft')
  assert.equal(
    requests.some((req) => req.url.includes(':publish')),
    false,
  )
})

test('publishEdge uploads package, polls operation, and submits certification notes', async () => {
  const requests = []
  const fakeFetch = async (url, init = {}) => {
    requests.push({ url, method: init.method ?? 'GET', headers: init.headers, body: init.body })
    if (url.endsWith('/submissions/draft/package')) {
      return new Response(null, { status: 202, headers: { location: 'op-upload-1' } })
    }
    if (url.endsWith('/submissions/draft/package/operations/op-upload-1')) {
      return jsonResponse({ status: 'Succeeded' })
    }
    if (url.endsWith('/submissions')) {
      return new Response(null, {
        status: 202,
        headers: {
          location:
            'https://api.addons.microsoftedge.microsoft.com/v1/products/prod-1/submissions/operations/op-sub-2',
        },
      })
    }
    if (url.endsWith('/submissions/operations/op-sub-2')) {
      return jsonResponse({ status: 'Succeeded' })
    }
    throw new Error(`Unexpected URL: ${url}`)
  }

  const result = await publishEdge({
    productId: 'prod-1',
    zipPath,
    notes: 'Minor layout fix',
    credentials: { clientId: 'edge-client', apiKey: 'edge-key' },
    fetch: fakeFetch,
    sleep: async () => {},
    log: () => {},
  })
  assert.equal(result.status, 'submitted')
  assert.equal(result.submissionOperationId, 'op-sub-2')
  const submitReq = requests.find((req) => req.url.endsWith('/submissions'))
  assert.deepEqual(JSON.parse(submitReq.body), { notes: 'Minor layout fix' })
  assert.equal(submitReq.headers['X-ClientID'], 'edge-client')
  assert.equal(submitReq.headers.Authorization, 'ApiKey edge-key')
})

test('publishApple uploads archives, updates Organizer Distributions, sets whatsNew, attaches builds, and submits', async () => {
  const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const keyPath = path.join(tempDir, 'AuthKey_TESTKEY123.p8')
  fs.writeFileSync(keyPath, ec.privateKey.export({ type: 'pkcs8', format: 'pem' }))

  const iosArchive = path.join(tempDir, 'App (iOS).xcarchive')
  fs.mkdirSync(iosArchive, { recursive: true })
  fs.writeFileSync(path.join(iosArchive, 'Info.plist'), '<plist/>')

  const execCalls = []
  mock.method(childProcess, 'execFileSync', (command, args, options) => {
    execCalls.push({ command, args, options })
    if (command == 'xcrun' && args[0] == 'python3' && args[2].includes('print(json.dumps')) {
      return JSON.stringify({ ApplicationProperties: { Team: '2RDKJDLNY8' } })
    }
    return ''
  })

  const ascCalls = []
  let buildChecks = 0
  const fakeFetch = async (url, init = {}) => {
    const method = init.method ?? 'GET'
    const body = init.body ? JSON.parse(init.body) : null
    ascCalls.push({ method, url, body })

    if (method == 'GET' && url.includes('/appStoreVersions?')) {
      return jsonResponse({ data: [] })
    }
    if (method == 'GET' && url.includes('/v1/builds?')) {
      buildChecks += 1
      if (buildChecks == 1) return jsonResponse({ data: [] }) // triggers upload
      if (buildChecks == 2)
        return jsonResponse({
          data: [{ id: 'build-1', attributes: { processingState: 'PROCESSING' } }],
        })
      return jsonResponse({ data: [{ id: 'build-1', attributes: { processingState: 'VALID' } }] })
    }
    if (method == 'POST' && url.endsWith('/v1/appStoreVersions')) {
      return jsonResponse(
        {
          data: {
            id: 'ver-1',
            attributes: { versionString: '1.2.3', releaseType: 'AFTER_APPROVAL' },
          },
        },
        { status: 201 },
      )
    }
    if (method == 'GET' && url.includes('/appStoreVersionLocalizations')) {
      return jsonResponse({
        data: [
          { id: 'loc-en', attributes: { locale: 'en-US' } },
          { id: 'loc-ja', attributes: { locale: 'ja' } },
        ],
      })
    }
    if (method == 'PATCH' && url.includes('/appStoreVersionLocalizations/')) {
      return jsonResponse({ data: { id: url.split('/').pop() } })
    }
    if (method == 'PATCH' && url.endsWith('/relationships/build')) {
      return new Response(null, { status: 204 })
    }
    if (method == 'GET' && url.includes('/reviewSubmissions?')) {
      return jsonResponse({ data: [] })
    }
    if (method == 'POST' && url.endsWith('/v1/reviewSubmissions')) {
      return jsonResponse({ data: { id: 'sub-1' } }, { status: 201 })
    }
    if (method == 'GET' && url.includes('/reviewSubmissions/sub-1/items')) {
      return jsonResponse({ data: [] })
    }
    if (method == 'POST' && url.endsWith('/v1/reviewSubmissionItems')) {
      return jsonResponse({ data: { id: 'item-1' } }, { status: 201 })
    }
    if (method == 'PATCH' && url.endsWith('/v1/reviewSubmissions/sub-1')) {
      return jsonResponse({ data: { id: 'sub-1', attributes: { state: 'WAITING_FOR_REVIEW' } } })
    }
    throw new Error(`Unexpected ASC request: ${method} ${url}`)
  }

  const hostPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: 'darwin' })
  try {
    const result = await publishApple({
      root: tempDir,
      appId: '6478456678',
      version: '1.2.3',
      buildNumber: '42',
      platforms: ['ios'],
      archives: { ios: { archivePath: iosArchive, teamId: '2RDKJDLNY8' } },
      configuredLocales: ['en', 'ja'],
      localeNotes: { en: 'English notes', ja: '日本語メモ' },
      credentials: {
        keyId: 'TESTKEY123',
        issuerId: 'issuer-uuid',
        privateKeyPath: keyPath,
        privateKey: fs.readFileSync(keyPath, 'utf8'),
      },
      fetch: fakeFetch,
      sleep: async () => {},
      log: () => {},
    })

    assert.equal(result.status, 'submitted')
    assert.equal(result.platforms.ios.buildId, 'build-1')
    assert.equal(result.platforms.ios.reviewSubmissionId, 'sub-1')

    const exportCall = execCalls.find(({ command }) => command == 'xcodebuild')
    assert.ok(exportCall)
    assert.ok(exportCall.args.includes('-exportArchive'))
    assert.ok(exportCall.args.includes('-allowProvisioningUpdates'))

    const distUpdate = execCalls.find(
      ({ command, args }) =>
        command == 'xcrun' &&
        args[0] == 'python3' &&
        args[2].includes('setdefault("Distributions"'),
    )
    assert.ok(distUpdate)

    const enPatch = ascCalls.find((c) => c.url.endsWith('/loc-en'))
    const jaPatch = ascCalls.find((c) => c.url.endsWith('/loc-ja'))
    assert.equal(enPatch.body.data.attributes.whatsNew, 'English notes')
    assert.equal(jaPatch.body.data.attributes.whatsNew, '日本語メモ')

    const submitPatch = ascCalls.find(
      (c) => c.method == 'PATCH' && c.url.endsWith('/reviewSubmissions/sub-1'),
    )
    assert.equal(submitPatch.body.data.attributes.submitted, true)
  } finally {
    Object.defineProperty(process, 'platform', hostPlatform)
  }
})

test('publishApple uploads all platforms before waiting for builds in parallel', async () => {
  const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const keyPath = path.join(tempDir, 'AuthKey_TESTKEY123.p8')
  fs.writeFileSync(keyPath, ec.privateKey.export({ type: 'pkcs8', format: 'pem' }))

  const iosArchive = path.join(tempDir, 'App (iOS).xcarchive')
  const macosArchive = path.join(tempDir, 'App (macOS).xcarchive')
  for (const dir of [iosArchive, macosArchive]) {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'Info.plist'), '<plist/>')
  }

  const events = []
  mock.method(childProcess, 'execFileSync', (command, args) => {
    if (command == 'xcodebuild') {
      const archiveArg = args[args.indexOf('-archivePath') + 1]
      events.push(`upload:${archiveArg.includes('iOS') ? 'IOS' : 'MAC_OS'}`)
      return ''
    }
    if (command == 'xcrun' && args[0] == 'python3' && args[2].includes('print(json.dumps')) {
      return JSON.stringify({ ApplicationProperties: { Team: '2RDKJDLNY8' } })
    }
    return ''
  })

  const buildChecks = { IOS: 0, MAC_OS: 0 }
  const fakeFetch = async (url, init = {}) => {
    const method = init.method ?? 'GET'
    if (method == 'GET' && url.includes('/appStoreVersions?')) {
      return jsonResponse({ data: [] })
    }
    if (method == 'GET' && url.includes('/v1/builds?')) {
      const platform = new URL(url).searchParams.get('filter[preReleaseVersion.platform]')
      buildChecks[platform] += 1
      if (buildChecks[platform] == 1) return jsonResponse({ data: [] })
      events.push(`poll:${platform}:${buildChecks[platform]}`)
      const state = buildChecks[platform] >= 3 ? 'VALID' : 'PROCESSING'
      return jsonResponse({
        data: [{ id: `build-${platform}`, attributes: { processingState: state } }],
      })
    }
    if (method == 'POST' && url.endsWith('/v1/appStoreVersions')) {
      const body = JSON.parse(init.body)
      return jsonResponse(
        {
          data: {
            id: `ver-${body.data.attributes.platform}`,
            attributes: { versionString: '1.2.3', releaseType: 'AFTER_APPROVAL' },
          },
        },
        { status: 201 },
      )
    }
    if (method == 'GET' && url.includes('/appStoreVersionLocalizations')) {
      return jsonResponse({ data: [{ id: 'loc-en', attributes: { locale: 'en-US' } }] })
    }
    if (method == 'PATCH' && url.includes('/appStoreVersionLocalizations/')) {
      return jsonResponse({ data: { id: 'loc-en' } })
    }
    if (method == 'PATCH' && url.endsWith('/relationships/build')) {
      return new Response(null, { status: 204 })
    }
    throw new Error(`Unexpected ASC request: ${method} ${url}`)
  }

  const hostPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: 'darwin' })
  try {
    const result = await publishApple({
      root: tempDir,
      appId: '6478456678',
      version: '1.2.3',
      buildNumber: '42',
      platforms: ['ios', 'macos'],
      archives: {
        ios: { archivePath: iosArchive, teamId: '2RDKJDLNY8' },
        macos: { archivePath: macosArchive, teamId: '2RDKJDLNY8' },
      },
      configuredLocales: ['en'],
      localeNotes: { en: 'Notes' },
      credentials: {
        keyId: 'TESTKEY123',
        issuerId: 'issuer-uuid',
        privateKeyPath: keyPath,
        privateKey: fs.readFileSync(keyPath, 'utf8'),
      },
      draft: true,
      fetch: fakeFetch,
      sleep: async () => {},
      log: () => {},
    })

    assert.equal(result.status, 'draft')
    assert.deepEqual(events.slice(0, 2), ['upload:IOS', 'upload:MAC_OS'])
    // Both platforms start polling before either finishes
    assert.deepEqual(events.slice(2, 4), ['poll:IOS:2', 'poll:MAC_OS:2'])
  } finally {
    Object.defineProperty(process, 'platform', hostPlatform)
  }
})

test('publishApple skips whatsNew and build PATCH calls when already up to date', async () => {
  const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const keyPath = path.join(tempDir, 'AuthKey_TESTKEY123.p8')
  fs.writeFileSync(keyPath, ec.privateKey.export({ type: 'pkcs8', format: 'pem' }))

  const iosArchive = path.join(tempDir, 'App (iOS).xcarchive')
  fs.mkdirSync(iosArchive, { recursive: true })
  fs.writeFileSync(path.join(iosArchive, 'Info.plist'), '<plist/>')

  const ascCalls = []
  const fakeFetch = async (url, init = {}) => {
    const method = init.method ?? 'GET'
    const body = init.body ? JSON.parse(init.body) : null
    ascCalls.push({ method, url, body })

    if (method == 'GET' && url.includes('/appStoreVersions?')) {
      return jsonResponse({
        data: [
          {
            id: 'ver-1',
            attributes: {
              versionString: '1.2.3',
              releaseType: 'AFTER_APPROVAL',
              appStoreState: 'PREPARE_FOR_SUBMISSION',
            },
            relationships: {
              build: { data: { type: 'builds', id: 'build-1' } },
            },
          },
        ],
      })
    }
    if (method == 'GET' && url.includes('/v1/builds?')) {
      return jsonResponse({ data: [{ id: 'build-1', attributes: { processingState: 'VALID' } }] })
    }
    if (method == 'GET' && url.includes('/appStoreVersionLocalizations')) {
      return jsonResponse({
        data: [
          { id: 'loc-en', attributes: { locale: 'en-US', whatsNew: 'Same notes' } },
          { id: 'loc-ja', attributes: { locale: 'ja', whatsNew: '古いメモ' } },
        ],
      })
    }
    if (method == 'PATCH' && url.includes('/appStoreVersionLocalizations/')) {
      return jsonResponse({ data: { id: url.split('/').pop() } })
    }
    if (method == 'GET' && url.includes('/reviewSubmissions?')) {
      return jsonResponse({ data: [] })
    }
    if (method == 'POST' && url.endsWith('/v1/reviewSubmissions')) {
      return jsonResponse({ data: { id: 'sub-1' } }, { status: 201 })
    }
    if (method == 'GET' && url.includes('/reviewSubmissions/sub-1/items')) {
      return jsonResponse({ data: [] })
    }
    if (method == 'POST' && url.endsWith('/v1/reviewSubmissionItems')) {
      return jsonResponse({ data: { id: 'item-1' } }, { status: 201 })
    }
    if (method == 'PATCH' && url.endsWith('/v1/reviewSubmissions/sub-1')) {
      return jsonResponse({ data: { id: 'sub-1', attributes: { state: 'WAITING_FOR_REVIEW' } } })
    }
    throw new Error(`Unexpected ASC request: ${method} ${url}`)
  }

  const result = await publishApple({
    root: tempDir,
    appId: '6478456678',
    version: '1.2.3',
    buildNumber: '42',
    platforms: ['ios'],
    archives: { ios: { archivePath: iosArchive, teamId: '2RDKJDLNY8' } },
    configuredLocales: ['en', 'ja'],
    localeNotes: { en: 'Same notes', ja: '新しいメモ' },
    credentials: {
      keyId: 'TESTKEY123',
      issuerId: 'issuer-uuid',
      privateKeyPath: keyPath,
      privateKey: fs.readFileSync(keyPath, 'utf8'),
    },
    fetch: fakeFetch,
    sleep: async () => {},
    log: () => {},
  })

  assert.equal(result.status, 'submitted')
  assert.equal(
    ascCalls.some((c) => c.method == 'PATCH' && c.url.endsWith('/loc-en')),
    false,
  )
  assert.equal(
    ascCalls.some((c) => c.method == 'PATCH' && c.url.endsWith('/loc-ja')),
    true,
  )
  assert.equal(
    ascCalls.some((c) => c.method == 'PATCH' && c.url.endsWith('/relationships/build')),
    false,
  )
})

test('resolveAppleLocaleNote prefers exact match and falls back to base language', () => {
  assert.equal(resolveAppleLocaleNote({ en: 'Base', 'en-GB': 'UK' }, 'en-GB'), 'UK')
  assert.equal(resolveAppleLocaleNote({ en: 'Base' }, 'en-US'), 'Base')
  assert.equal(resolveAppleLocaleNote({ ja: '日本語' }, 'ja'), '日本語')
  assert.equal(resolveAppleLocaleNote({ en: 'Base' }, 'ko'), undefined)
})

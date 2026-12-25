import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { build, zipArchivePath } from './build.mjs'
import { readTargetManifest } from './manifest.mjs'
import {
  archiveSafari,
  defaultArchivesDirectory,
  findSafariArchive,
  hasSafariProject,
  readSafariMetadata,
  SAFARI_PLATFORMS,
  verifySafariArchive,
} from './safari.mjs'
import { publishApple, resolveAppleLocaleNote } from './stores/apple.mjs'
import { publishChrome } from './stores/chrome.mjs'
import { publishEdge } from './stores/edge.mjs'
import { publishFirefox } from './stores/firefox.mjs'

export const STORES = ['firefox', 'chrome', 'edge', 'apple']
const LOCALE_HEADING_RE = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/
const EDGE_WAF_RE = /[<>{};]|--/
const APPLE_WHATS_NEW_MAX = 4000
const EDGE_NOTES_MAX = 2000

export function defaultCredentialsPath(env = process.env) {
  if (env.SOEXT_CREDENTIALS) return expandHomePath(env.SOEXT_CREDENTIALS)
  return path.join(os.homedir(), '.config', 'soext', 'credentials.json')
}

export function expandHomePath(filePath, baseDir) {
  if (!filePath) return filePath
  if (filePath == '~') return os.homedir()
  if (filePath.startsWith('~/') || filePath.startsWith('~\\')) {
    return path.join(os.homedir(), filePath.slice(2))
  }
  if (path.isAbsolute(filePath)) return filePath
  return baseDir ? path.resolve(baseDir, filePath) : path.resolve(filePath)
}

/**
 * Parses a RELEASE_NOTES.md file with `# <version>` and `## <locale|edge-notes>` sections.
 * @param {string} markdown
 * @param {{expectedVersion?: string}} [options]
 */
export function parseReleaseNotes(markdown, { expectedVersion } = {}) {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n')
  let version = null
  let currentHeading = null
  const sections = new Map()

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (version == null) {
      if (!line.trim()) continue
      const match = line.match(/^#\s+v?(\d+(?:\.\d+){1,3})\s*$/)
      if (!match) {
        throw new Error(
          `Expected release notes to start with a "# <version>" heading (line ${i + 1})`,
        )
      }
      version = match[1]
      continue
    }

    const headingMatch = line.match(/^##\s+(.+?)\s*$/)
    if (headingMatch) {
      const heading = headingMatch[1]
      if (heading != 'edge-notes' && !LOCALE_HEADING_RE.test(heading)) {
        throw new Error(`Invalid release notes section heading "## ${heading}" (line ${i + 1})`)
      }
      const normalizedKey = [...sections.keys()].find(
        (key) => key.toLowerCase() == heading.toLowerCase(),
      )
      if (normalizedKey) {
        throw new Error(`Duplicate release notes section "## ${heading}" (line ${i + 1})`)
      }
      currentHeading = heading
      sections.set(heading, [])
      continue
    }

    if (currentHeading == null) {
      if (line.trim()) {
        throw new Error(
          `Unexpected text before first "## <locale>" heading in release notes (line ${i + 1})`,
        )
      }
      continue
    }

    sections.get(currentHeading).push(line)
  }

  if (version == null) {
    throw new Error('Release notes file is empty; expected "# <version>" heading')
  }
  if (expectedVersion != null && version != expectedVersion) {
    throw new Error(
      `Release notes version mismatch: file has ${version}, extension is ${expectedVersion}`,
    )
  }

  const locales = {}
  let edgeNotes
  for (const [heading, contentLines] of sections) {
    const text = contentLines.join('\n').trim()
    if (!text) {
      throw new Error(`Release notes section "## ${heading}" is empty`)
    }
    if (heading == 'edge-notes') {
      if (text.length > EDGE_NOTES_MAX) {
        throw new Error(
          `Release notes "## edge-notes" exceeds ${EDGE_NOTES_MAX} characters (${text.length})`,
        )
      }
      if (EDGE_WAF_RE.test(text)) {
        throw new Error(
          'Release notes "## edge-notes" contains punctuation (<, >, {, }, ;, or --) that can trigger Microsoft Edge API WAF blocks. Rephrase as plain prose.',
        )
      }
      edgeNotes = text
    } else {
      locales[heading] = text
    }
  }

  if (!Object.keys(locales).length && !edgeNotes) {
    throw new Error('Release notes file contains no "## <locale>" sections')
  }

  return { version, locales, edgeNotes }
}

/**
 * Maps parsed release note locales to Firefox AMO API v5 `release_notes` keys.
 */
export function buildFirefoxReleaseNotes(localeNotes, { defaultLocale = 'en-US' } = {}) {
  const result = {}
  const hasExplicitDefault = Object.keys(localeNotes).some(
    (key) => key.toLowerCase() == defaultLocale.toLowerCase(),
  )
  for (const [locale, text] of Object.entries(localeNotes)) {
    if (locale.toLowerCase() == 'en') {
      if (!hasExplicitDefault) result[defaultLocale] = text
    } else {
      result[locale] = text
    }
  }
  return result
}

/**
 * @param {{credentialsPath?: string, env?: NodeJS.ProcessEnv, warn?: typeof console.warn}} [options]
 */
export function loadRawCredentials({
  credentialsPath,
  env = process.env,
  warn = console.warn,
} = {}) {
  const resolvedPath = credentialsPath
    ? expandHomePath(credentialsPath)
    : defaultCredentialsPath(env)
  let fileData = {}
  let baseDir = path.dirname(resolvedPath)

  if (fs.existsSync(resolvedPath)) {
    if (process.platform != 'win32') {
      const mode = fs.statSync(resolvedPath).mode & 0o777
      if ((mode & 0o077) != 0) {
        warn(
          `Warning: credentials file ${resolvedPath} is readable by group/others (mode ${mode.toString(8)}). Run: chmod 600 "${resolvedPath}"`,
        )
      }
    }
    fileData = JSON.parse(fs.readFileSync(resolvedPath, 'utf8'))
    if (!fileData || typeof fileData != 'object' || Array.isArray(fileData)) {
      throw new Error(`Expected a JSON object in credentials file: ${resolvedPath}`)
    }
  } else if (credentialsPath) {
    throw new Error(`Credentials file not found: ${resolvedPath}`)
  } else {
    baseDir = process.cwd()
  }

  return { path: resolvedPath, baseDir, data: fileData, env }
}

/**
 * @param {string} store
 * @param {ReturnType<typeof loadRawCredentials>} raw
 * @param {{publisherIdOverride?: string}} [options]
 */
function resolveStoreCredentials(store, raw, { publisherIdOverride } = {}) {
  const { data, baseDir, env } = raw
  if (store == 'firefox') {
    const apiKey = env.AMO_API_KEY ?? data.firefox?.apiKey
    const apiSecret = env.AMO_API_SECRET ?? data.firefox?.apiSecret
    if (!apiKey || !apiSecret) {
      throw new Error(
        `Missing Firefox AMO credentials (firefox.apiKey and firefox.apiSecret in ${raw.path}, or AMO_API_KEY / AMO_API_SECRET)`,
      )
    }
    return { apiKey, apiSecret }
  }

  if (store == 'chrome') {
    const publisherId = publisherIdOverride ?? env.CWS_PUBLISHER_ID ?? data.chrome?.publisherId
    if (!publisherId) {
      throw new Error(
        `Missing Chrome Web Store publisherId (chrome.publisherId in ${raw.path}, publish.chrome.publisherId, or CWS_PUBLISHER_ID)`,
      )
    }
    let serviceAccount = data.chrome?.serviceAccount
    if (!serviceAccount && env.CWS_SERVICE_ACCOUNT_KEY) {
      const value = env.CWS_SERVICE_ACCOUNT_KEY.trim()
      if (value.startsWith('{')) {
        serviceAccount = JSON.parse(value)
      } else {
        const keyPath = expandHomePath(value)
        serviceAccount = JSON.parse(fs.readFileSync(keyPath, 'utf8'))
      }
    }
    if (!serviceAccount) {
      const keyPathValue = env.CWS_SERVICE_ACCOUNT_KEY_PATH ?? data.chrome?.serviceAccountKeyPath
      if (!keyPathValue) {
        throw new Error(
          `Missing Chrome service account key (chrome.serviceAccountKeyPath in ${raw.path}, or CWS_SERVICE_ACCOUNT_KEY)`,
        )
      }
      const keyPath = expandHomePath(keyPathValue, baseDir)
      if (!fs.existsSync(keyPath)) {
        throw new Error(`Chrome service account key file not found: ${keyPath}`)
      }
      serviceAccount = JSON.parse(fs.readFileSync(keyPath, 'utf8'))
    }
    if (!serviceAccount?.client_email || !serviceAccount?.private_key) {
      throw new Error('Chrome service account JSON must include client_email and private_key')
    }
    return { publisherId, serviceAccount }
  }

  if (store == 'edge') {
    const clientId = env.EDGE_CLIENT_ID ?? data.edge?.clientId
    const apiKey = env.EDGE_API_KEY ?? data.edge?.apiKey
    if (!clientId || !apiKey) {
      throw new Error(
        `Missing Microsoft Edge credentials (edge.clientId and edge.apiKey in ${raw.path}, or EDGE_CLIENT_ID / EDGE_API_KEY)`,
      )
    }
    return { clientId, apiKey }
  }

  if (store == 'apple') {
    const keyId = env.ASC_KEY_ID ?? data.apple?.keyId
    const issuerId = env.ASC_ISSUER_ID ?? data.apple?.issuerId
    const privateKeyPathRaw = env.ASC_PRIVATE_KEY_PATH ?? data.apple?.privateKeyPath
    const inlinePrivateKey = env.ASC_PRIVATE_KEY ?? data.apple?.privateKey
    if (!keyId || !issuerId || (!privateKeyPathRaw && !inlinePrivateKey)) {
      throw new Error(
        `Missing Apple App Store Connect credentials (apple.keyId, apple.issuerId, apple.privateKeyPath in ${raw.path}, or ASC_KEY_ID / ASC_ISSUER_ID / ASC_PRIVATE_KEY_PATH)`,
      )
    }
    let privateKeyPath
    let privateKey = inlinePrivateKey
    if (privateKeyPathRaw) {
      privateKeyPath = expandHomePath(privateKeyPathRaw, baseDir)
      if (!fs.existsSync(privateKeyPath)) {
        throw new Error(`Apple App Store Connect .p8 key file not found: ${privateKeyPath}`)
      }
      privateKey = fs.readFileSync(privateKeyPath, 'utf8')
    }
    return { keyId, issuerId, privateKeyPath, privateKey }
  }

  throw new Error(`Unknown store: ${store}`)
}

function readFirefoxAddonId(project) {
  const configured = project.config.publish?.firefox
  if (configured === false) return null
  if (configured?.id) return configured.id
  if (!fs.existsSync(path.join(project.root, 'manifest.firefox.json'))) return null
  const firefoxManifest = readTargetManifest(project.root, 2)
  return firefoxManifest.browser_specific_settings?.gecko?.id ?? null
}

/**
 * @param {{root: string, config: any}} project
 * @param {string[]} [requestedStores]
 */
export function resolveStoreSelection(project, requestedStores) {
  const publishConfig = project.config.publish ?? {}
  const configured = {
    firefox: Boolean(readFirefoxAddonId(project)),
    chrome: Boolean(publishConfig.chrome?.extensionId),
    edge: Boolean(publishConfig.edge?.productId),
    apple: Boolean(publishConfig.apple?.appId && hasSafariProject(project.root)),
  }

  if (requestedStores?.length) {
    const unique = [
      ...new Set(requestedStores.map((store) => store.trim().toLowerCase()).filter(Boolean)),
    ]
    for (const store of unique) {
      if (!STORES.includes(store)) {
        throw new Error(`Unknown store "${store}". Choose from: ${STORES.join(', ')}`)
      }
      if (!configured[store]) {
        throw new Error(
          store == 'firefox'
            ? 'Firefox is not configured (expected browser_specific_settings.gecko.id in manifest.firefox.json or publish.firefox.id)'
            : store == 'apple'
              ? 'Apple App Store is not configured (expected publish.apple.appId and a safari/ Xcode project)'
              : `${store} is not configured in soext.config.mjs (publish.${store})`,
        )
      }
    }
    return unique
  }

  const selected = STORES.filter((store) => configured[store])
  if (!selected.length) {
    throw new Error(
      'No publishing stores configured. Add a publish block to soext.config.mjs (and/or gecko.id in manifest.firefox.json).',
    )
  }
  return selected
}

/**
 * Publishes the current extension version to Firefox AMO, Chrome Web Store, Microsoft Edge, and/or Apple App Store.
 * @param {{root: string, config: any}} project
 * @param {{
 *   stores?: string[],
 *   draft?: boolean,
 *   dryRun?: boolean,
 *   overwrite?: boolean,
 *   notesPath?: string,
 *   credentialsPath?: string,
 *   archivesDir?: string,
 *   env?: NodeJS.ProcessEnv,
 *   fetch?: typeof globalThis.fetch,
 *   sleep?: (ms: number) => Promise<void>,
 *   pollIntervals?: Partial<Record<'firefox' | 'chrome' | 'edge' | 'apple', number>>,
 *   log?: typeof console.log,
 *   warn?: typeof console.warn,
 * }} [options]
 */
export async function publish(
  project,
  {
    stores: requestedStores,
    draft = false,
    dryRun = false,
    overwrite = false,
    notesPath,
    credentialsPath,
    archivesDir = defaultArchivesDirectory(),
    env = process.env,
    fetch = globalThis.fetch,
    sleep,
    pollIntervals = {},
    log = console.log,
    warn = console.warn,
  } = {},
) {
  const { root, config } = project
  const publishConfig = config.publish ?? {}
  const stores = resolveStoreSelection(project, requestedStores)

  const mv3Manifest = readTargetManifest(root, 3)
  const version = mv3Manifest.version
  const firefoxAddonId = stores.includes('firefox') ? readFirefoxAddonId(project) : null
  const safariMetadata = stores.includes('apple') ? readSafariMetadata(root) : null

  if (stores.includes('apple') && process.platform != 'darwin' && !dryRun) {
    throw new Error('Publishing to Apple App Store requires macOS and Xcode.')
  }

  const chromePublishType = publishConfig.chrome?.publishType ?? 'DEFAULT_PUBLISH'
  if (
    stores.includes('chrome') &&
    !['DEFAULT_PUBLISH', 'STAGED_PUBLISH'].includes(chromePublishType)
  ) {
    throw new Error(`Invalid publish.chrome.publishType: ${chromePublishType}`)
  }

  const appleReleaseType = publishConfig.apple?.releaseType ?? 'AFTER_APPROVAL'
  if (stores.includes('apple') && !['AFTER_APPROVAL', 'MANUAL'].includes(appleReleaseType)) {
    throw new Error(`Invalid publish.apple.releaseType: ${appleReleaseType}`)
  }

  const applePlatforms = publishConfig.apple?.platforms ?? SAFARI_PLATFORMS
  if (stores.includes('apple')) {
    if (!Array.isArray(applePlatforms) || !applePlatforms.length) {
      throw new Error('publish.apple.platforms must be a non-empty array of "ios" and/or "macos"')
    }
    for (const platform of applePlatforms) {
      if (!SAFARI_PLATFORMS.includes(platform)) {
        throw new Error(`Invalid publish.apple.platforms entry: ${platform}`)
      }
    }
  }

  const appleLocales = publishConfig.apple?.locales ?? ['en']
  const resolvedNotesPath = path.resolve(root, notesPath ?? 'RELEASE_NOTES.md')
  const requiresNotes = stores.includes('firefox') || stores.includes('apple')
  let releaseNotes = null
  if (fs.existsSync(resolvedNotesPath)) {
    releaseNotes = parseReleaseNotes(fs.readFileSync(resolvedNotesPath, 'utf8'), {
      expectedVersion: version,
    })
  } else if (requiresNotes || notesPath) {
    throw new Error(`Release notes file not found: ${resolvedNotesPath}`)
  }

  if (stores.includes('apple')) {
    for (const locale of appleLocales) {
      const note = resolveAppleLocaleNote(releaseNotes.locales, locale)
      if (!note) {
        throw new Error(
          `Release notes (${path.relative(root, resolvedNotesPath)}) missing required Apple locale "${locale}"`,
        )
      }
      if (note.length > APPLE_WHATS_NEW_MAX) {
        throw new Error(
          `Release notes for "${locale}" exceed Apple's ${APPLE_WHATS_NEW_MAX}-character limit (${note.length})`,
        )
      }
    }
  }

  const firefoxNotes =
    stores.includes('firefox') && releaseNotes
      ? buildFirefoxReleaseNotes(releaseNotes.locales, {
          defaultLocale: publishConfig.firefox?.defaultLocale ?? 'en-US',
        })
      : undefined
  if (stores.includes('firefox') && (!firefoxNotes || !Object.keys(firefoxNotes).length)) {
    throw new Error(
      `Release notes (${path.relative(root, resolvedNotesPath)}) must include at least one locale section (e.g. "## en") for Firefox AMO`,
    )
  }

  const rawCredentials = loadRawCredentials({ credentialsPath, env, warn })
  /** @type {Record<string, ReturnType<typeof resolveStoreCredentials>>} */
  const credentials = {}
  for (const store of stores) {
    credentials[store] = resolveStoreCredentials(store, rawCredentials, {
      publisherIdOverride: publishConfig.chrome?.publisherId,
    })
  }

  // Locate or plan required release artifacts
  const needsMv2 = stores.includes('firefox')
  const needsMv3 = stores.includes('chrome') || stores.includes('edge')
  const mv2Zip = needsMv2 ? zipArchivePath(project, 2, version) : null
  const mv3Zip = needsMv3 ? zipArchivePath(project, 3, version) : null

  const safariArchives = {}
  if (stores.includes('apple')) {
    for (const platform of applePlatforms) {
      safariArchives[platform] = overwrite
        ? null
        : findSafariArchive(root, platform, {
            archivesDir,
            version,
            buildNumber: safariMetadata.buildNumber,
          })
    }
  }

  if (dryRun) {
    log(
      `Dry run: publish v${version}${safariMetadata ? ` (build ${safariMetadata.buildNumber})` : ''} [${draft ? 'draft' : 'submit'}]`,
    )
    log(`Stores: ${stores.join(', ')}`)
    if (mv2Zip) {
      const exists = !overwrite && fs.existsSync(mv2Zip)
      log(`  MV2 ZIP: ${mv2Zip} (${exists ? 'reuse' : 'would build'})`)
    }
    if (mv3Zip) {
      const exists = !overwrite && fs.existsSync(mv3Zip)
      log(`  MV3 ZIP: ${mv3Zip} (${exists ? 'reuse' : 'would build'})`)
    }
    if (stores.includes('apple')) {
      for (const platform of applePlatforms) {
        const found = safariArchives[platform]
        log(`  Safari (${platform}): ${found ? `${found.archivePath} (reuse)` : 'would archive'}`)
      }
    }
    if (releaseNotes) {
      log(
        `  Release notes (${path.relative(root, resolvedNotesPath)}): locales=[${Object.keys(releaseNotes.locales).join(', ')}]${releaseNotes.edgeNotes ? ', edge-notes=yes' : ''}`,
      )
    }
    return {
      version,
      buildNumber: safariMetadata?.buildNumber,
      dryRun: true,
      draft,
      stores,
      results: {},
    }
  }

  // Auto-build missing (or overwritten) artifacts before uploading
  if (needsMv2 && (overwrite || !fs.existsSync(mv2Zip))) {
    await build(project, { mv: 2, overwrite })
  }
  if (needsMv3 && (overwrite || !fs.existsSync(mv3Zip))) {
    await build(project, { mv: 3, overwrite })
  }
  if (stores.includes('apple')) {
    const missingPlatforms = applePlatforms.filter((platform) => !safariArchives[platform])
    if (missingPlatforms.length) {
      const builtPaths = archiveSafari(project, { platforms: missingPlatforms, archivesDir })
      for (const [index, platform] of missingPlatforms.entries()) {
        safariArchives[platform] = verifySafariArchive(builtPaths[index], {
          version,
          buildNumber: safariMetadata.buildNumber,
          platform,
          requirePopup: fs.existsSync(path.join(root, 'options.html')),
        })
      }
    }
  }

  // Publish to each store, isolating failures so every store gets reported cleanly
  const results = {}
  const errors = []

  for (const store of stores) {
    try {
      if (store == 'firefox') {
        results.firefox = await publishFirefox({
          addonId: firefoxAddonId,
          zipPath: mv2Zip,
          channel: publishConfig.firefox?.channel ?? 'listed',
          releaseNotes: firefoxNotes,
          credentials: credentials.firefox,
          draft,
          fetch,
          sleep,
          ...(pollIntervals.firefox ? { pollIntervalMs: pollIntervals.firefox } : {}),
          log,
        })
      } else if (store == 'chrome') {
        results.chrome = await publishChrome({
          publisherId: credentials.chrome.publisherId,
          extensionId: publishConfig.chrome.extensionId,
          zipPath: mv3Zip,
          publishType: chromePublishType,
          credentials: credentials.chrome,
          draft,
          fetch,
          sleep,
          ...(pollIntervals.chrome ? { pollIntervalMs: pollIntervals.chrome } : {}),
          log,
        })
      } else if (store == 'edge') {
        results.edge = await publishEdge({
          productId: publishConfig.edge.productId,
          zipPath: mv3Zip,
          notes: releaseNotes?.edgeNotes ?? '',
          credentials: credentials.edge,
          draft,
          fetch,
          sleep,
          ...(pollIntervals.edge ? { pollIntervalMs: pollIntervals.edge } : {}),
          log,
        })
      } else if (store == 'apple') {
        results.apple = await publishApple({
          root,
          appId: publishConfig.apple.appId,
          version,
          buildNumber: safariMetadata.buildNumber,
          platforms: applePlatforms,
          archives: safariArchives,
          configuredLocales: appleLocales,
          localeNotes: releaseNotes.locales,
          releaseType: appleReleaseType,
          credentials: credentials.apple,
          draft,
          fetch,
          sleep,
          ...(pollIntervals.apple ? { pollIntervalMs: pollIntervals.apple } : {}),
          log,
        })
      }
    } catch (error) {
      results[store] = { store, status: 'failed', error: error.message }
      errors.push({ store, error })
      console.error(`${store}: FAILED — ${error.message}`)
    }
  }

  log('\nPublish summary:')
  for (const store of stores) {
    const entry = results[store]
    log(`  ${store.padEnd(8)} ${entry.status}${entry.error ? ` (${entry.error})` : ''}`)
  }

  if (errors.length) {
    const summary = errors.map(({ store, error }) => `${store}: ${error.message}`).join('\n')
    throw new Error(`Publish failed for ${errors.length} store(s):\n${summary}`)
  }

  return {
    version,
    buildNumber: safariMetadata?.buildNumber,
    dryRun: false,
    draft,
    stores,
    results,
  }
}

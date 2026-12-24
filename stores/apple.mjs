import childProcess from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { recordArchiveDistribution, writePlist } from '../safari.mjs'
import { signEs256Jwt } from './jwt.mjs'

const ASC_API_BASE = 'https://api.appstoreconnect.apple.com'

const PLATFORM_MAP = {
  ios: 'IOS',
  macos: 'MAC_OS',
}

const PLATFORM_LABELS = {
  ios: 'iOS',
  macos: 'macOS',
}

const EDITABLE_STATES = new Set([
  'PREPARE_FOR_SUBMISSION',
  'DEVELOPER_REJECTED',
  'REJECTED',
  'METADATA_REJECTED',
  'INVALID_BINARY',
])

const SUBMITTED_STATES = new Set([
  'WAITING_FOR_REVIEW',
  'IN_REVIEW',
  'PENDING_DEVELOPER_RELEASE',
  'PENDING_APPLE_RELEASE',
  'PROCESSING_FOR_APP_STORE',
  'READY_FOR_SALE',
  'READY_FOR_DISTRIBUTION',
])

function createAscAuthHeader({ keyId, issuerId, privateKey }) {
  const now = Math.floor(Date.now() / 1000)
  const token = signEs256Jwt(
    {
      iss: issuerId,
      iat: now,
      exp: now + 900,
      aud: 'appstoreconnect-v1',
    },
    privateKey,
    keyId,
  )
  return `Bearer ${token}`
}

async function ascRequest(credentials, method, apiPath, body, { fetch = globalThis.fetch } = {}) {
  const headers = {
    Authorization: createAscAuthHeader(credentials),
    Accept: 'application/json',
  }
  const init = { method, headers }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json'
    init.body = JSON.stringify(body)
  }
  const response = await fetch(`${ASC_API_BASE}${apiPath}`, init)
  if (response.status == 204) return null
  const text = await response.text()
  let parsed = null
  if (text) {
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = text
    }
  }
  if (!response.ok) {
    const detail = typeof parsed == 'string' ? parsed : JSON.stringify(parsed)
    throw new Error(
      `App Store Connect ${method} ${apiPath} failed (HTTP ${response.status}): ${detail}`,
    )
  }
  return parsed
}

export function resolveAppleLocaleNote(localeNotes, ascLocale) {
  const target = ascLocale.toLowerCase()
  for (const [key, value] of Object.entries(localeNotes)) {
    if (key.toLowerCase() == target) return value
  }
  const base = target.split('-')[0]
  for (const [key, value] of Object.entries(localeNotes)) {
    if (key.toLowerCase() == base) return value
  }
  return undefined
}

export function uploadSafariArchive({
  root,
  platform,
  archivePath,
  appId,
  teamId,
  buildNumber,
  credentials,
  log = console.log,
}) {
  if (process.platform != 'darwin') {
    throw new Error('Uploading Safari archives requires macOS and Xcode.')
  }
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `soext-export-${platform}-`))
  const exportDir = path.join(tempDir, 'export')
  const plistPath = path.join(tempDir, 'ExportOptions.plist')
  fs.mkdirSync(exportDir, { recursive: true })
  writePlist(plistPath, {
    destination: 'upload',
    manageAppVersionAndBuildNumber: false,
    method: 'app-store-connect',
    signingStyle: 'automatic',
    teamID: teamId,
    uploadSymbols: true,
  })

  let keyPath = credentials.privateKeyPath
  if (!keyPath) {
    keyPath = path.join(tempDir, `AuthKey_${credentials.keyId}.p8`)
    fs.writeFileSync(keyPath, credentials.privateKey, { mode: 0o600 })
  }

  const logPath = path.join(root, '.scratch', `safari-upload-${platform}.log`)
  fs.mkdirSync(path.dirname(logPath), { recursive: true })
  const output = fs.openSync(logPath, 'w')
  const label = PLATFORM_LABELS[platform] ?? platform
  log(
    `Apple App Store (${label}): uploading ${path.basename(archivePath)}…\nUpload log: ${logPath}`,
  )
  try {
    childProcess.execFileSync(
      'xcodebuild',
      [
        '-exportArchive',
        '-archivePath',
        archivePath,
        '-exportPath',
        exportDir,
        '-exportOptionsPlist',
        plistPath,
        '-allowProvisioningUpdates',
        '-authenticationKeyPath',
        keyPath,
        '-authenticationKeyID',
        credentials.keyId,
        '-authenticationKeyIssuerID',
        credentials.issuerId,
      ],
      { cwd: root, stdio: ['ignore', output, output] },
    )
  } catch {
    console.error(fs.readFileSync(logPath, 'utf8').split('\n').slice(-60).join('\n'))
    throw new Error(`Apple upload failed for ${platform}. Full log: ${logPath}`)
  } finally {
    fs.closeSync(output)
    fs.rmSync(tempDir, { recursive: true, force: true })
  }

  recordArchiveDistribution(archivePath, {
    adamId: appId,
    teamId,
    buildNumber,
  })
}

async function findAscBuild(credentials, { appId, ascPlatform, version, buildNumber }, options) {
  const query = new URLSearchParams({
    'filter[app]': String(appId),
    'filter[preReleaseVersion.platform]': ascPlatform,
    'filter[preReleaseVersion.version]': version,
    'filter[version]': String(buildNumber),
    limit: '10',
  })
  const response = await ascRequest(credentials, 'GET', `/v1/builds?${query}`, undefined, options)
  return response?.data?.[0] ?? null
}

async function waitForValidBuild(
  credentials,
  params,
  { fetch, sleep, pollIntervalMs, maxPollAttempts, log, isCancelled = () => false },
) {
  const label = params.platformLabel ?? params.ascPlatform
  for (let attempt = 0; attempt < maxPollAttempts; attempt += 1) {
    if (isCancelled()) return null
    const build = await findAscBuild(credentials, params, { fetch })
    const state = build?.attributes?.processingState
    if (state == 'VALID') return build
    if (state == 'FAILED' || state == 'INVALID') {
      throw new Error(
        `App Store Connect build ${params.version} (${params.buildNumber}) for ${label} failed processing (${state})`,
      )
    }
    if (attempt == 0) {
      log(
        `Apple App Store (${label}): waiting for build ${params.version} (${params.buildNumber}) to finish processing…`,
      )
    }
    await sleep(pollIntervalMs)
  }
  if (isCancelled()) return null
  throw new Error(
    `Timed out waiting for App Store Connect build ${params.version} (${params.buildNumber}) for ${label} to become VALID`,
  )
}

/**
 * Uploads (if needed) and submits iOS and/or macOS Safari archives to App Store Connect.
 */
export async function publishApple({
  root,
  appId,
  version,
  buildNumber,
  platforms = ['ios', 'macos'],
  archives,
  configuredLocales = [],
  localeNotes,
  releaseType = 'AFTER_APPROVAL',
  credentials,
  draft = false,
  fetch = globalThis.fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  pollIntervalMs = 15000,
  maxPollAttempts = 80,
  log = console.log,
}) {
  const platformResults = {}
  const pending = []

  // Upload all needed platforms before waiting so Apple processes them concurrently
  for (const platform of platforms) {
    const ascPlatform = PLATFORM_MAP[platform]
    if (!ascPlatform) throw new Error(`Unsupported Apple platform: ${platform}`)
    const label = PLATFORM_LABELS[platform]
    const archive = archives[platform]
    if (!archive) throw new Error(`Missing Safari archive for ${platform}`)

    // Check whether this version is already submitted/live on ASC before uploading
    const versionsQuery = new URLSearchParams({
      'filter[platform]': ascPlatform,
      include: 'build',
      limit: '20',
    })
    const existingVersions =
      (
        await ascRequest(
          credentials,
          'GET',
          `/v1/apps/${encodeURIComponent(appId)}/appStoreVersions?${versionsQuery}`,
          undefined,
          { fetch },
        )
      )?.data ?? []

    const matchingSubmitted = existingVersions.find(
      (item) =>
        item.attributes?.versionString == version &&
        SUBMITTED_STATES.has(item.attributes?.appStoreState),
    )
    if (matchingSubmitted) {
      log(
        `Apple App Store (${label}): v${version} is already ${matchingSubmitted.attributes.appStoreState}; skipping`,
      )
      platformResults[platform] = {
        status: 'already-submitted',
        versionId: matchingSubmitted.id,
        appStoreState: matchingSubmitted.attributes.appStoreState,
      }
      continue
    }

    const build = await findAscBuild(
      credentials,
      { appId, ascPlatform, version, buildNumber },
      { fetch },
    )
    const buildState = build?.attributes?.processingState
    if (buildState == 'FAILED' || buildState == 'INVALID') {
      throw new Error(
        `App Store Connect already has a ${buildState} build for ${label} v${version} (${buildNumber}). Bump the build number before re-uploading.`,
      )
    }
    if (!build) {
      uploadSafariArchive({
        root,
        platform,
        archivePath: archive.archivePath,
        appId,
        teamId: archive.teamId,
        buildNumber,
        credentials,
        log,
      })
    } else {
      log(`Apple App Store (${label}): reusing existing ASC build ${build.id} (${buildState})`)
    }

    pending.push({ platform, ascPlatform, label, existingVersions, build })
  }

  let cancelled = false
  try {
    await Promise.all(
      pending.map(async (entry) => {
        if (entry.build?.attributes?.processingState == 'VALID') return
        entry.build = await waitForValidBuild(
          credentials,
          {
            appId,
            ascPlatform: entry.ascPlatform,
            platformLabel: entry.label,
            version,
            buildNumber,
          },
          { fetch, sleep, pollIntervalMs, maxPollAttempts, log, isCancelled: () => cancelled },
        )
      }),
    )
  } finally {
    cancelled = true
  }

  for (const { platform, ascPlatform, label, existingVersions, build } of pending) {
    let appStoreVersion = existingVersions.find((item) =>
      EDITABLE_STATES.has(item.attributes?.appStoreState),
    )
    let attachedBuildId = null
    if (appStoreVersion) {
      attachedBuildId = appStoreVersion.relationships?.build?.data?.id ?? null
      if (
        appStoreVersion.attributes?.versionString != version ||
        appStoreVersion.attributes?.releaseType != releaseType
      ) {
        log(
          `Apple App Store (${label}): updating editable version ${appStoreVersion.id} to v${version}…`,
        )
        const updated = await ascRequest(
          credentials,
          'PATCH',
          `/v1/appStoreVersions/${appStoreVersion.id}`,
          {
            data: {
              type: 'appStoreVersions',
              id: appStoreVersion.id,
              attributes: {
                versionString: version,
                releaseType,
              },
            },
          },
          { fetch },
        )
        appStoreVersion = updated?.data ?? appStoreVersion
      }
    } else {
      log(`Apple App Store (${label}): creating App Store version v${version} (${releaseType})…`)
      const created = await ascRequest(
        credentials,
        'POST',
        '/v1/appStoreVersions',
        {
          data: {
            type: 'appStoreVersions',
            attributes: {
              platform: ascPlatform,
              versionString: version,
              releaseType,
            },
            relationships: {
              app: {
                data: {
                  type: 'apps',
                  id: String(appId),
                },
              },
            },
          },
        },
        { fetch },
      )
      appStoreVersion = created.data
    }

    const localizationsResponse = await ascRequest(
      credentials,
      'GET',
      `/v1/appStoreVersions/${appStoreVersion.id}/appStoreVersionLocalizations?limit=50`,
      undefined,
      { fetch },
    )
    const localizations = localizationsResponse?.data ?? []
    if (!localizations.length) {
      throw new Error(
        `App Store Connect returned no localizations for ${label} version ${appStoreVersion.id}`,
      )
    }
    const missingForAsc = localizations
      .map((loc) => loc.attributes?.locale)
      .filter((locale) => !resolveAppleLocaleNote(localeNotes, locale))
    if (missingForAsc.length) {
      throw new Error(
        `Release notes missing for App Store Connect ${label} localization(s): ${missingForAsc.join(', ')}`,
      )
    }
    const ascLocales = localizations.map((loc) => loc.attributes?.locale)
    const missingConfigured = configuredLocales.filter(
      (configured) =>
        !ascLocales.some(
          (ascLocale) =>
            ascLocale.toLowerCase() == configured.toLowerCase() ||
            ascLocale.toLowerCase().split('-')[0] == configured.toLowerCase(),
        ),
    )
    if (missingConfigured.length) {
      throw new Error(
        `Configured Apple locale(s) not enabled in App Store Connect (${label}): ${missingConfigured.join(', ')} (found: ${ascLocales.join(', ')})`,
      )
    }

    for (const loc of localizations) {
      const locale = loc.attributes.locale
      const whatsNew = resolveAppleLocaleNote(localeNotes, locale)
      const currentWhatsNew = (loc.attributes.whatsNew ?? '').replace(/\r\n/g, '\n')
      if (currentWhatsNew == whatsNew) continue
      log(`Apple App Store (${label}): updating What's New (${locale})…`)
      await ascRequest(
        credentials,
        'PATCH',
        `/v1/appStoreVersionLocalizations/${loc.id}`,
        {
          data: {
            type: 'appStoreVersionLocalizations',
            id: loc.id,
            attributes: { whatsNew },
          },
        },
        { fetch },
      )
    }

    if (attachedBuildId != build.id) {
      log(`Apple App Store (${label}): attaching build ${build.id}…`)
      await ascRequest(
        credentials,
        'PATCH',
        `/v1/appStoreVersions/${appStoreVersion.id}/relationships/build`,
        {
          data: {
            type: 'builds',
            id: build.id,
          },
        },
        { fetch },
      )
    }

    if (draft) {
      log(
        `Apple App Store (${label}): staged v${version} (${buildNumber}); skipping review submission (--draft)`,
      )
      platformResults[platform] = {
        status: 'draft',
        versionId: appStoreVersion.id,
        buildId: build.id,
        locales: ascLocales,
      }
      continue
    }

    const openSubmissionsQuery = new URLSearchParams({
      'filter[platform]': ascPlatform,
      'filter[state]': 'READY_FOR_REVIEW,UNRESOLVED_ISSUES',
      limit: '10',
    })
    const openSubmissions =
      (
        await ascRequest(
          credentials,
          'GET',
          `/v1/apps/${encodeURIComponent(appId)}/reviewSubmissions?${openSubmissionsQuery}`,
          undefined,
          { fetch },
        )
      )?.data ?? []
    let submission = openSubmissions[0]
    if (!submission) {
      const createdSubmission = await ascRequest(
        credentials,
        'POST',
        '/v1/reviewSubmissions',
        {
          data: {
            type: 'reviewSubmissions',
            attributes: { platform: ascPlatform },
            relationships: {
              app: {
                data: {
                  type: 'apps',
                  id: String(appId),
                },
              },
            },
          },
        },
        { fetch },
      )
      submission = createdSubmission.data
    }

    const existingItems =
      (
        await ascRequest(
          credentials,
          'GET',
          `/v1/reviewSubmissions/${submission.id}/items?limit=50`,
          undefined,
          { fetch },
        )
      )?.data ?? []
    const alreadyAttached = existingItems.some(
      (item) => item.relationships?.appStoreVersion?.data?.id == appStoreVersion.id,
    )
    if (!alreadyAttached) {
      await ascRequest(
        credentials,
        'POST',
        '/v1/reviewSubmissionItems',
        {
          data: {
            type: 'reviewSubmissionItems',
            relationships: {
              reviewSubmission: {
                data: {
                  type: 'reviewSubmissions',
                  id: submission.id,
                },
              },
              appStoreVersion: {
                data: {
                  type: 'appStoreVersions',
                  id: appStoreVersion.id,
                },
              },
            },
          },
        },
        { fetch },
      )
    }

    log(`Apple App Store (${label}): submitting for review…`)
    await ascRequest(
      credentials,
      'PATCH',
      `/v1/reviewSubmissions/${submission.id}`,
      {
        data: {
          type: 'reviewSubmissions',
          id: submission.id,
          attributes: { submitted: true },
        },
      },
      { fetch },
    )
    log(`Apple App Store (${label}): submitted`)
    platformResults[platform] = {
      status: 'submitted',
      versionId: appStoreVersion.id,
      buildId: build.id,
      reviewSubmissionId: submission.id,
      locales: ascLocales,
    }
  }

  const statuses = Object.values(platformResults).map((entry) => entry.status)
  const overallStatus = statuses.every((s) => s == 'already-submitted')
    ? 'already-submitted'
    : draft
      ? 'draft'
      : 'submitted'

  return {
    store: 'apple',
    status: overallStatus,
    appId,
    platforms: platformResults,
  }
}

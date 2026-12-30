import childProcess from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { mergeLocaleCatalogs, readLocaleCatalogs } from './locales.mjs'
import { readManifest } from './manifest.mjs'
import { createPopup } from './project.mjs'

/** @typedef {'ios' | 'macos'} SafariPlatform */

/** @type {SafariPlatform[]} */
export const SAFARI_PLATFORMS = ['ios', 'macos']
export const SAFARI_LOCALES_OVERRIDES = 'safari/locales.json'
export const SAFARI_LOCALES_DIR = 'safari/Shared (Extension)/Resources/_locales'

/**
 * Generates Safari-specific _locales by merging root _locales with safari/locales.json.
 * Returns [] when safari/locales.json does not exist.
 * @param {{root?: string, dryRun?: boolean}} [options]
 * @returns {string[]} Written or removed paths (also returned during a dry run).
 */
export function prepareSafariLocales({ root = process.cwd(), dryRun = false } = {}) {
  root = path.resolve(root)
  const overridesPath = path.join(root, SAFARI_LOCALES_OVERRIDES)
  if (!fs.existsSync(overridesPath)) return []

  const localesDir = path.join(root, '_locales')
  if (!fs.existsSync(localesDir)) {
    throw new Error(`Cannot apply ${SAFARI_LOCALES_OVERRIDES}: missing _locales directory`)
  }
  const catalogs = readLocaleCatalogs(localesDir)
  if (!catalogs.size) {
    throw new Error(`Cannot apply ${SAFARI_LOCALES_OVERRIDES}: no locale files found in _locales`)
  }
  const overrides = JSON.parse(fs.readFileSync(overridesPath, 'utf8'))
  const { merged } = mergeLocaleCatalogs(catalogs, overrides)

  const outputDir = path.join(root, SAFARI_LOCALES_DIR)
  const changed = []
  for (const [locale, messages] of merged) {
    const file = path.join(outputDir, locale, 'messages.json')
    const content = `${JSON.stringify(messages, null, 2)}\n`
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') == content) continue
    changed.push(file)
    if (!dryRun) {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, content, 'utf8')
    }
  }
  if (fs.existsSync(outputDir)) {
    for (const entry of fs
      .readdirSync(outputDir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))) {
      if (merged.has(entry.name)) continue
      const stale = path.join(outputDir, entry.name)
      changed.push(stale)
      if (!dryRun) fs.rmSync(stale, { recursive: true, force: true })
    }
  }
  return changed
}

function assertSafariLocalesReference(projectPath, root) {
  if (!fs.existsSync(path.join(root, SAFARI_LOCALES_OVERRIDES))) return
  const pbxprojPath = path.join(projectPath, 'project.pbxproj')
  const pbxproj = fs.readFileSync(pbxprojPath, 'utf8')
  if (/path\s*=\s*"?\.\.\/\.\.\/\.\.\/_locales"?;/.test(pbxproj)) {
    throw new Error(
      `${SAFARI_LOCALES_OVERRIDES} exists, but ${pbxprojPath} still references ../../../_locales. Point it at ${SAFARI_LOCALES_DIR} instead.`,
    )
  }
}

export function findSafariProject(root) {
  const directory = path.join(root, 'safari')
  const projects = fs
    .readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.endsWith('.xcodeproj'))
  if (projects.length != 1)
    throw new Error(`Expected exactly one .xcodeproj in safari/, found ${projects.length}`)
  return path.join(directory, projects[0].name)
}

export function hasSafariProject(root) {
  return fs.existsSync(path.join(root, 'safari'))
}

export function safariSchemeName(projectName, platform) {
  if (!SAFARI_PLATFORMS.includes(platform)) throw new Error('Choose macos or ios.')
  return `${projectName} (${platform == 'ios' ? 'iOS' : 'macOS'})`
}

export function defaultArchivesDirectory() {
  return path.join(os.homedir(), 'Library', 'Developer', 'Xcode', 'Archives')
}

export function readSafariMetadata(root) {
  root = path.resolve(root)
  const projectPath = findSafariProject(root)
  const name = path.basename(projectPath, '.xcodeproj')
  const baseVersion = readManifest(root, 'manifest.mv3.json', 3).version
  const safariManifestPath = 'safari/Shared (Extension)/Resources/manifest.json'
  const safariVersion = readManifest(root, safariManifestPath, 3).version
  if (safariVersion != baseVersion) {
    throw new Error(`Version mismatch in ${safariManifestPath}: ${safariVersion} != ${baseVersion}`)
  }
  const pbxprojPath = path.join(projectPath, 'project.pbxproj')
  const pbxproj = fs.readFileSync(pbxprojPath, 'utf8')
  const marketingVersions = [
    ...new Set(
      [...pbxproj.matchAll(/MARKETING_VERSION\s*=\s*([^;]+);/g)].map((match) =>
        match[1].trim().replace(/^"|"$/g, ''),
      ),
    ),
  ]
  const buildNumbers = [
    ...new Set(
      [...pbxproj.matchAll(/CURRENT_PROJECT_VERSION\s*=\s*([^;]+);/g)].map((match) =>
        match[1].trim().replace(/^"|"$/g, ''),
      ),
    ),
  ]
  const teams = [
    ...new Set(
      [...pbxproj.matchAll(/DEVELOPMENT_TEAM\s*=\s*([^;]+);/g)]
        .map((match) => match[1].trim().replace(/^"|"$/g, ''))
        .filter(Boolean),
    ),
  ]
  if (!marketingVersions.length || !buildNumbers.length) {
    throw new Error(`Expected build and marketing versions in ${pbxprojPath}`)
  }
  if (marketingVersions.length != 1 || marketingVersions[0] != baseVersion) {
    throw new Error(
      `MARKETING_VERSION mismatch in ${pbxprojPath}: ${marketingVersions.join(', ')} != ${baseVersion}`,
    )
  }
  if (buildNumbers.length != 1 || !/^\d+$/.test(buildNumbers[0])) {
    throw new Error(
      `Expected a single numeric CURRENT_PROJECT_VERSION in ${pbxprojPath}, found ${buildNumbers.join(', ')}`,
    )
  }
  return {
    projectPath,
    name,
    version: baseVersion,
    buildNumber: buildNumbers[0],
    teamId: teams.length == 1 ? teams[0] : undefined,
  }
}

const READ_PLIST_PY = [
  'import base64, datetime, json, plistlib, sys',
  'with open(sys.argv[1], "rb") as f: data = plistlib.load(f)',
  'def default(v):',
  '  if isinstance(v, datetime.datetime): return v.isoformat() + ("Z" if v.tzinfo is None else "")',
  '  if isinstance(v, (bytes, bytearray)): return base64.b64encode(v).decode("ascii")',
  '  return str(v)',
  'print(json.dumps(data, default=default))',
].join('\n')

const WRITE_PLIST_PY = [
  'import json, plistlib, sys',
  'with open(sys.argv[1], "wb") as f: plistlib.dump(json.loads(sys.stdin.read()), f)',
].join('\n')

const APPEND_DISTRIBUTION_PY = [
  'import json, os, plistlib, sys',
  'path = sys.argv[1]',
  'entry = json.loads(sys.stdin.read())',
  'with open(path, "rb") as f: data = plistlib.load(f)',
  'data.setdefault("Distributions", []).append(entry)',
  'tmp = path + ".tmp"',
  'with open(tmp, "wb") as f: plistlib.dump(data, f)',
  'os.replace(tmp, path)',
].join('\n')

export function readPlistJson(filePath) {
  const output = childProcess.execFileSync('xcrun', ['python3', '-c', READ_PLIST_PY, filePath], {
    encoding: 'utf8',
  })
  return JSON.parse(output)
}

export function writePlist(filePath, data) {
  childProcess.execFileSync('xcrun', ['python3', '-c', WRITE_PLIST_PY, filePath], {
    input: JSON.stringify(data),
    encoding: 'utf8',
  })
}

export function formatArchivePath(archivesDir, scheme, now = new Date()) {
  const pad = (number) => String(number).padStart(2, '0')
  const dateFolder = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
  const timeStamp = `${dateFolder} ${pad(now.getHours())}.${pad(now.getMinutes())}.${pad(now.getSeconds())}`
  const directory = path.join(archivesDir, dateFolder)
  let candidate = path.join(directory, `${scheme} ${timeStamp}.xcarchive`)
  let suffix = 2
  while (fs.existsSync(candidate)) {
    candidate = path.join(directory, `${scheme} ${timeStamp}-${suffix}.xcarchive`)
    suffix += 1
  }
  return candidate
}

/**
 * Sanity-checks a built Safari .xcarchive's Info.plists and bundled WebExtension manifest.
 * @param {string} archivePath
 * @param {{version?: string, buildNumber?: string | number, platform?: SafariPlatform, requirePopup?: boolean}} [options]
 */
export function verifySafariArchive(
  archivePath,
  { version, buildNumber, platform, requirePopup = false } = {},
) {
  const archivePlistPath = path.join(archivePath, 'Info.plist')
  if (!fs.existsSync(archivePlistPath)) {
    throw new Error(`Archive Info.plist not found: ${archivePlistPath}`)
  }
  const archiveInfo = readPlistJson(archivePlistPath)
  const props = archiveInfo.ApplicationProperties ?? {}
  if (version != null && props.CFBundleShortVersionString != version) {
    throw new Error(
      `Archive version mismatch in ${archivePath}: expected ${version}, found ${props.CFBundleShortVersionString}`,
    )
  }
  if (buildNumber != null && String(props.CFBundleVersion) != String(buildNumber)) {
    throw new Error(
      `Archive build number mismatch in ${archivePath}: expected ${buildNumber}, found ${props.CFBundleVersion}`,
    )
  }
  if (!props.ApplicationPath) {
    throw new Error(`Archive ApplicationPath missing in ${archivePlistPath}`)
  }

  const appPath = path.join(archivePath, 'Products', props.ApplicationPath)
  const isMac =
    platform == 'macos' ||
    (platform == null && fs.existsSync(path.join(appPath, 'Contents', 'Info.plist')))
  const appPlistPath = isMac
    ? path.join(appPath, 'Contents', 'Info.plist')
    : path.join(appPath, 'Info.plist')
  if (!fs.existsSync(appPlistPath)) {
    throw new Error(`App Info.plist not found in archive: ${appPlistPath}`)
  }
  const appInfo = readPlistJson(appPlistPath)
  if (version != null && appInfo.CFBundleShortVersionString != version) {
    throw new Error(
      `App version mismatch in ${appPlistPath}: expected ${version}, found ${appInfo.CFBundleShortVersionString}`,
    )
  }
  if (buildNumber != null && String(appInfo.CFBundleVersion) != String(buildNumber)) {
    throw new Error(
      `App build number mismatch in ${appPlistPath}: expected ${buildNumber}, found ${appInfo.CFBundleVersion}`,
    )
  }
  if (appInfo.ITSAppUsesNonExemptEncryption !== false) {
    throw new Error(
      `Expected ITSAppUsesNonExemptEncryption = false in ${appPlistPath}, found ${JSON.stringify(appInfo.ITSAppUsesNonExemptEncryption)}`,
    )
  }

  const pluginsDir = isMac
    ? path.join(appPath, 'Contents', 'PlugIns')
    : path.join(appPath, 'PlugIns')
  const extensions = fs.existsSync(pluginsDir)
    ? fs
        .readdirSync(pluginsDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && entry.name.endsWith('.appex'))
    : []
  if (extensions.length != 1) {
    throw new Error(`Expected exactly one .appex in ${pluginsDir}, found ${extensions.length}`)
  }
  const appexPath = path.join(pluginsDir, extensions[0].name)
  const appexPlistPath = isMac
    ? path.join(appexPath, 'Contents', 'Info.plist')
    : path.join(appexPath, 'Info.plist')
  const appexInfo = readPlistJson(appexPlistPath)
  if (version != null && appexInfo.CFBundleShortVersionString != version) {
    throw new Error(
      `Extension version mismatch in ${appexPlistPath}: expected ${version}, found ${appexInfo.CFBundleShortVersionString}`,
    )
  }
  if (buildNumber != null && String(appexInfo.CFBundleVersion) != String(buildNumber)) {
    throw new Error(
      `Extension build number mismatch in ${appexPlistPath}: expected ${buildNumber}, found ${appexInfo.CFBundleVersion}`,
    )
  }

  const resourcesDir = isMac ? path.join(appexPath, 'Contents', 'Resources') : appexPath
  const manifestPath = path.join(resourcesDir, 'manifest.json')
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Bundled extension manifest.json not found: ${manifestPath}`)
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  if (version != null && manifest.version != version) {
    throw new Error(
      `Bundled manifest.json version mismatch in ${manifestPath}: expected ${version}, found ${manifest.version}`,
    )
  }
  const popupPath = path.join(resourcesDir, 'browser_action.html')
  if (requirePopup && !fs.existsSync(popupPath)) {
    throw new Error(`Bundled browser_action.html not found: ${popupPath}`)
  }

  return {
    archivePath,
    platform: isMac ? 'macos' : 'ios',
    scheme: archiveInfo.SchemeName,
    bundleId: props.CFBundleIdentifier,
    teamId: props.Team,
    version: props.CFBundleShortVersionString,
    buildNumber: String(props.CFBundleVersion),
    info: archiveInfo,
  }
}

/**
 * Finds the newest Xcode Organizer archive matching this extension's scheme, version and build number.
 * @param {string} root
 * @param {SafariPlatform} platform
 * @param {{archivesDir?: string, version?: string, buildNumber?: string | number}} [options]
 */
export function findSafariArchive(
  root,
  platform,
  { archivesDir = defaultArchivesDirectory(), version, buildNumber } = {},
) {
  const metadata = readSafariMetadata(root)
  const expectedVersion = version ?? metadata.version
  const expectedBuild = String(buildNumber ?? metadata.buildNumber)
  const expectedScheme = safariSchemeName(metadata.name, platform)
  if (!fs.existsSync(archivesDir)) return null

  const matches = []
  for (const dateEntry of fs.readdirSync(archivesDir, { withFileTypes: true })) {
    if (!dateEntry.isDirectory()) continue
    const dateDir = path.join(archivesDir, dateEntry.name)
    for (const entry of fs.readdirSync(dateDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.endsWith('.xcarchive')) continue
      const archivePath = path.join(dateDir, entry.name)
      const plistPath = path.join(archivePath, 'Info.plist')
      if (!fs.existsSync(plistPath)) continue
      try {
        const info = readPlistJson(plistPath)
        const props = info.ApplicationProperties ?? {}
        if (
          info.SchemeName == expectedScheme &&
          props.CFBundleShortVersionString == expectedVersion &&
          String(props.CFBundleVersion) == expectedBuild
        ) {
          const stat = fs.statSync(archivePath)
          const timestamp =
            typeof info.CreationDate == 'string' || typeof info.CreationDate == 'number'
              ? Date.parse(String(info.CreationDate)) || stat.mtimeMs
              : stat.mtimeMs
          matches.push({ archivePath, timestamp })
        }
      } catch {
        // Ignore unreadable/corrupt unrelated archives
      }
    }
  }
  if (!matches.length) return null
  matches.sort((a, b) => b.timestamp - a.timestamp)
  return verifySafariArchive(matches[0].archivePath, {
    version: expectedVersion,
    buildNumber: expectedBuild,
    platform,
    requirePopup: fs.existsSync(path.join(root, 'options.html')),
  })
}

/**
 * Records an App Store upload event in .xcarchive/Info.plist so Xcode Organizer shows Uploaded status.
 * @param {string} archivePath
 * @param {{adamId?: string | number, teamId?: string, buildNumber?: string | number, uploadedAt?: Date | string, warnings?: unknown[]}} [options]
 */
export function recordArchiveDistribution(
  archivePath,
  { adamId, teamId, buildNumber, uploadedAt = new Date(), warnings = [] } = {},
) {
  const plistPath = path.join(archivePath, 'Info.plist')
  const info = readPlistJson(plistPath)
  const existing = Array.isArray(info.Distributions) ? info.Distributions : []
  const alreadyRecorded = existing.some(
    (entry) =>
      entry?.destination == 'upload' &&
      String(entry?.uploadedBuildNumber) == String(buildNumber) &&
      ['success', 'warnings'].includes(entry?.uploadEvent?.state),
  )
  if (alreadyRecorded) return false

  const iso =
    uploadedAt instanceof Date ? uploadedAt.toISOString().replace(/\.\d{3}Z$/, 'Z') : uploadedAt
  const hasWarnings = warnings.length > 0
  const distribution = {
    adamId: String(adamId),
    destination: 'upload',
    identifier: crypto.randomUUID(),
    preparationEvent: {
      date: iso,
      errors: [],
      infoMessages: [],
      shortTitle: 'Prepared',
      state: 'success',
      title: 'Prepared archive for uploading',
      warnings: [],
    },
    task: 'distribute',
    teamID: String(teamId),
    uploadDestination: 'App Store',
    uploadedBuildNumber: String(buildNumber),
    uploadEvent: {
      date: iso,
      errors: [],
      infoMessages: [],
      shortTitle: hasWarnings ? 'Uploaded with warnings' : 'Uploaded',
      state: hasWarnings ? 'warnings' : 'success',
      title: hasWarnings ? 'Uploaded with warnings' : 'Uploaded to Apple',
      warnings,
    },
  }
  childProcess.execFileSync('xcrun', ['python3', '-c', APPEND_DISTRIBUTION_PY, plistPath], {
    input: JSON.stringify(distribution),
    encoding: 'utf8',
  })
  return true
}

/**
 * Creates clean Release .xcarchive(s) in Xcode's Archives directory using a fresh temp DerivedData.
 * @param {{root: string}} project
 * @param {{platforms?: SafariPlatform[], dryRun?: boolean, archivesDir?: string}} [options]
 */
export function archiveSafari(
  { root },
  { platforms = SAFARI_PLATFORMS, dryRun = false, archivesDir = defaultArchivesDirectory() } = {},
) {
  if (process.platform != 'darwin') {
    throw new Error('Safari release archives require macOS and Xcode.')
  }
  for (const platform of platforms) {
    if (!SAFARI_PLATFORMS.includes(platform)) throw new Error('Choose macos or ios.')
  }
  root = path.resolve(root)
  const metadata = readSafariMetadata(root)
  assertSafariLocalesReference(metadata.projectPath, root)
  const hasOptions = fs.existsSync(path.join(root, 'options.html'))
  if (!dryRun) {
    if (hasOptions) createPopup({ root })
    prepareSafariLocales({ root })
  }

  const archives = []
  for (const platform of platforms) {
    const scheme = safariSchemeName(metadata.name, platform)
    const archivePath = formatArchivePath(archivesDir, scheme)
    if (dryRun) {
      console.log(
        `Would archive ${scheme} v${metadata.version} (${metadata.buildNumber}) -> ${archivePath}`,
      )
      archives.push(archivePath)
      continue
    }
    fs.mkdirSync(path.dirname(archivePath), { recursive: true })
    const derivedData = fs.mkdtempSync(path.join(os.tmpdir(), `soext-archive-${platform}-`))
    const log = path.join(root, '.scratch', `safari-archive-${platform}.log`)
    fs.mkdirSync(path.dirname(log), { recursive: true })
    const output = fs.openSync(log, 'w')
    console.log(
      `Archiving ${scheme} v${metadata.version} (${metadata.buildNumber})…\nArchive log: ${log}`,
    )
    try {
      childProcess.execFileSync(
        'xcodebuild',
        [
          '-project',
          metadata.projectPath,
          '-scheme',
          scheme,
          '-configuration',
          'Release',
          '-destination',
          platform == 'ios' ? 'generic/platform=iOS' : 'generic/platform=macOS',
          '-derivedDataPath',
          derivedData,
          '-archivePath',
          archivePath,
          'archive',
        ],
        { cwd: root, stdio: ['ignore', output, output] },
      )
    } catch {
      console.error(fs.readFileSync(log, 'utf8').split('\n').slice(-60).join('\n'))
      throw new Error(`Safari archive failed for ${scheme}. Full log: ${log}`)
    } finally {
      fs.closeSync(output)
      fs.rmSync(derivedData, { recursive: true, force: true })
    }
    verifySafariArchive(archivePath, {
      version: metadata.version,
      buildNumber: metadata.buildNumber,
      platform,
      requirePopup: hasOptions,
    })
    console.log(`Built: ${archivePath}`)
    archives.push(archivePath)
  }
  return archives
}

/**
 * @param {Record<string, {name: string, udid: string, state: string, isAvailable: boolean}[]>} devices
 * @param {string} [requested]
 */
export function selectSimulator(devices, requested) {
  const available = Object.entries(devices)
    .filter(([runtime]) => runtime.startsWith('com.apple.CoreSimulator.SimRuntime.iOS-'))
    .sort(([a], [b]) => b.localeCompare(a, 'en', { numeric: true }))
    .flatMap(([, devices]) => devices.filter((device) => device.isAvailable))
  const candidates = available.filter((device) =>
    requested
      ? device.udid == requested || device.name == requested
      : device.name.startsWith('iPhone'),
  )
  const device = candidates.find((device) => device.state == 'Booted') || candidates[0]
  if (!device)
    throw new Error(
      requested
        ? `No available iOS simulator matches "${requested}". Run xcrun simctl list devices available to see choices.`
        : 'No iPhone simulator is available. Install an iOS simulator runtime in Xcode first.',
    )
  return device
}

/**
 * Builds and launches the Safari app using the extension's existing Xcode project.
 * @param {{root: string}} project
 * @param {{platform?: 'macos' | 'ios', device?: string}} [options]
 */
export function devSafari({ root }, { platform = 'macos', device } = {}) {
  if (!['macos', 'ios'].includes(platform)) throw new Error('Choose macos or ios.')
  if (device && platform != 'ios') throw new Error('--device is only supported for iOS.')
  if (process.platform != 'darwin')
    throw new Error('Safari development builds require macOS and Xcode.')
  root = path.resolve(root)
  const project = findSafariProject(root)
  assertSafariLocalesReference(project, root)
  const name = path.basename(project, '.xcodeproj')
  const simulator =
    platform == 'ios'
      ? selectSimulator(
          JSON.parse(
            childProcess.execFileSync(
              'xcrun',
              ['simctl', 'list', 'devices', 'available', '--json'],
              {
                encoding: 'utf8',
              },
            ),
          ).devices,
          device,
        )
      : null

  if (fs.existsSync(path.join(root, 'options.html'))) createPopup({ root })
  prepareSafariLocales({ root })
  const derivedData = path.join(root, '.scratch', `safari-${platform}`)
  const log = path.join(root, '.scratch', `safari-${platform}.log`)
  fs.mkdirSync(path.dirname(log), { recursive: true })
  const output = fs.openSync(log, 'w')
  console.log(`Building Safari for ${simulator?.name || 'macOS'}…\nBuild log: ${log}`)
  try {
    childProcess.execFileSync(
      'xcodebuild',
      [
        '-project',
        project,
        '-scheme',
        `${name} (${platform == 'ios' ? 'iOS' : 'macOS'})`,
        '-configuration',
        'Debug',
        '-destination',
        simulator ? `platform=iOS Simulator,id=${simulator.udid}` : 'platform=macOS',
        '-derivedDataPath',
        derivedData,
        'build',
      ],
      { cwd: root, stdio: ['ignore', output, output] },
    )
  } catch {
    console.error(fs.readFileSync(log, 'utf8').split('\n').slice(-60).join('\n'))
    throw new Error(`Safari build failed. Full log: ${log}`)
  } finally {
    fs.closeSync(output)
  }

  const app = path.join(
    derivedData,
    'Build/Products',
    platform == 'ios' ? 'Debug-iphonesimulator' : 'Debug',
    `${name}.app`,
  )
  const run = (command, args) => childProcess.execFileSync(command, args, { stdio: 'inherit' })
  if (simulator) {
    if (simulator.state != 'Booted') run('xcrun', ['simctl', 'boot', simulator.udid])
    run('open', ['-a', 'Simulator', '--args', '-CurrentDeviceUDID', simulator.udid])
    run('xcrun', ['simctl', 'bootstatus', simulator.udid, '-b'])
    run('xcrun', ['simctl', 'install', simulator.udid, app])
    const bundleId = childProcess
      .execFileSync(
        '/usr/libexec/PlistBuddy',
        ['-c', 'Print :CFBundleIdentifier', path.join(app, 'Info.plist')],
        { encoding: 'utf8' },
      )
      .trim()
    run('xcrun', ['simctl', 'launch', '--terminate-running-process', simulator.udid, bundleId])
  } else {
    run(
      '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister',
      ['-f', app],
    )
    run('open', [app])
  }
  console.log('Safari development app is ready. Reload the site to use the updated extension.')
}

/**
 * Overrides (or clears) the iOS/iPadOS Simulator status bar to Apple's clean 9:41 promo state.
 * Targets `--device` when supplied, otherwise all currently booted simulators.
 * @param {{device?: string, clear?: boolean, time?: string}} [options]
 */
export function setSafariStatusBar({ device, clear = false, time = '9:41' } = {}) {
  if (process.platform != 'darwin') {
    throw new Error('Simulator status bar overrides require macOS and Xcode.')
  }
  const devices = JSON.parse(
    childProcess.execFileSync('xcrun', ['simctl', 'list', 'devices', 'available', '--json'], {
      encoding: 'utf8',
    }),
  ).devices

  let targets
  if (device) {
    const simulator = selectSimulator(devices, device)
    if (simulator.state != 'Booted') {
      throw new Error(
        `Simulator "${simulator.name}" is not booted. Launch it first with \`soext safari ios\`.`,
      )
    }
    targets = [simulator]
  } else {
    targets = Object.entries(devices)
      .filter(([runtime]) => runtime.startsWith('com.apple.CoreSimulator.SimRuntime.iOS-'))
      .flatMap(([, list]) => list.filter((entry) => entry.isAvailable && entry.state == 'Booted'))
    if (!targets.length) {
      throw new Error('No booted iOS simulator found. Launch one first with `soext safari ios`.')
    }
  }

  for (const simulator of targets) {
    if (clear) {
      childProcess.execFileSync('xcrun', ['simctl', 'status_bar', simulator.udid, 'clear'])
      console.log(`Cleared status bar override on ${simulator.name}`)
    } else {
      childProcess.execFileSync('xcrun', [
        'simctl',
        'status_bar',
        simulator.udid,
        'override',
        '--time',
        time,
        '--dataNetwork',
        'wifi',
        '--wifiMode',
        'active',
        '--wifiBars',
        '3',
        '--cellularMode',
        'active',
        '--cellularBars',
        '4',
        '--batteryState',
        'charged',
        '--batteryLevel',
        '100',
      ])
      console.log(`Set clean ${time} status bar on ${simulator.name}`)
    }
  }
  return targets
}

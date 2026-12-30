import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, mock, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  archiveSafari,
  devSafari,
  findSafariArchive,
  prepareSafariLocales,
  recordArchiveDistribution,
  setSafariStatusBar,
  verifySafariArchive,
} from '../index.mjs'
import { selectSimulator } from '../safari.mjs'

const execFileSync = childProcess.execFileSync
const hostPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
let root
let archivesDir
let calls
let devices
let buildError
let plistMap

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(
    filePath,
    typeof content == 'string' ? content : JSON.stringify(content, null, 2),
  )
}

function createFakeArchive(
  archivePath,
  {
    platform,
    name = 'Renamed Extension',
    version = '1.2.3',
    buildNumber = '42',
    encryption = false,
    manifestVersion = version,
    includePopup = true,
    distributions,
  },
) {
  const isMac = platform == 'macos'
  const scheme = `${name} (${isMac ? 'macOS' : 'iOS'})`
  const appRel = `Applications/${name}.app`
  const appPath = path.join(archivePath, 'Products', appRel)
  const appPlist = isMac
    ? path.join(appPath, 'Contents', 'Info.plist')
    : path.join(appPath, 'Info.plist')
  const appexPath = isMac
    ? path.join(appPath, 'Contents', 'PlugIns', `${name} Extension.appex`)
    : path.join(appPath, 'PlugIns', `${name} Extension.appex`)
  const appexPlist = isMac
    ? path.join(appexPath, 'Contents', 'Info.plist')
    : path.join(appexPath, 'Info.plist')
  const resourcesDir = isMac ? path.join(appexPath, 'Contents', 'Resources') : appexPath

  const archivePlist = path.join(archivePath, 'Info.plist')
  writeFile(archivePlist, '<plist/>')
  writeFile(appPlist, '<plist/>')
  writeFile(appexPlist, '<plist/>')
  writeFile(path.join(resourcesDir, 'manifest.json'), {
    manifest_version: 3,
    name,
    version: manifestVersion,
  })
  if (includePopup) writeFile(path.join(resourcesDir, 'browser_action.html'), '<body/>')

  plistMap.set(archivePlist, {
    ApplicationProperties: {
      ApplicationPath: appRel,
      CFBundleIdentifier: 'dev.example.RenamedExtension',
      CFBundleShortVersionString: version,
      CFBundleVersion: buildNumber,
      Team: '2RDKJDLNY8',
    },
    ArchiveVersion: 2,
    CreationDate: '2026-12-24T01:00:00Z',
    Name: scheme,
    SchemeName: scheme,
    ...(distributions ? { Distributions: distributions } : {}),
  })
  plistMap.set(appPlist, {
    CFBundleShortVersionString: version,
    CFBundleVersion: buildNumber,
    ITSAppUsesNonExemptEncryption: encryption,
  })
  plistMap.set(appexPlist, {
    CFBundleShortVersionString: version,
    CFBundleVersion: buildNumber,
  })
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'soext-safari-'))
  archivesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soext-archives-'))
  fs.mkdirSync(path.join(root, 'safari', 'Renamed Extension.xcodeproj'), { recursive: true })
  writeFile(path.join(root, 'manifest.mv3.json'), {
    manifest_version: 3,
    name: 'Renamed Extension',
    version: '1.2.3',
  })
  writeFile(path.join(root, 'safari/Shared (Extension)/Resources/manifest.json'), {
    manifest_version: 3,
    name: 'Renamed Extension',
    version: '1.2.3',
  })
  writeFile(
    path.join(root, 'safari/Renamed Extension.xcodeproj/project.pbxproj'),
    'CURRENT_PROJECT_VERSION = 42;\nDEVELOPMENT_TEAM = 2RDKJDLNY8;\nMARKETING_VERSION = 1.2.3;\n',
  )
  fs.writeFileSync(path.join(root, 'options.html'), '<body>Live options</body>')
  fs.writeFileSync(path.join(root, 'manifest.json'), 'Current unpacked browser manifest')
  Object.defineProperty(process, 'platform', { value: 'darwin' })
  calls = []
  devices = {}
  buildError = false
  plistMap = new Map()
  mock.method(console, 'log', () => {})
  mock.method(console, 'error', () => {})
  mock.method(childProcess, 'execFileSync', (command, args, options) => {
    calls.push({ command, args, options })
    if (command == 'xcrun' && args[1] == 'list') return JSON.stringify({ devices })
    if (command == 'xcrun' && args[0] == 'python3') {
      const script = args[2]
      const target = args[3]
      if (script.includes('print(json.dumps')) {
        if (!plistMap.has(target)) throw new Error(`Unexpected plist read: ${target}`)
        return JSON.stringify(plistMap.get(target))
      }
      return ''
    }
    if (command == '/usr/libexec/PlistBuddy') return 'dev.example.RenamedExtension\n'
    if (command == 'xcodebuild') {
      if (buildError) {
        fs.writeSync(options.stdio[1], 'Useful compiler error\n')
        throw new Error('xcodebuild failed')
      }
      if (args.includes('archive')) {
        const archivePath = args[args.indexOf('-archivePath') + 1]
        const scheme = args[args.indexOf('-scheme') + 1]
        const platform = scheme.includes('(iOS)') ? 'ios' : 'macos'
        createFakeArchive(archivePath, { platform })
      }
    }
    return ''
  })
})

afterEach(() => {
  mock.restoreAll()
  Object.defineProperty(process, 'platform', hostPlatform)
  fs.rmSync(root, { recursive: true, force: true })
  fs.rmSync(archivesDir, { recursive: true, force: true })
})

test('simulator selection prefers a booted iPhone, then the newest available iOS runtime', () => {
  const older = { name: 'iPhone 15', udid: 'older', state: 'Booted', isAvailable: true }
  const newer = { name: 'iPhone 17 Pro', udid: 'newer', state: 'Shutdown', isAvailable: true }
  const unavailable = { ...newer, udid: 'unavailable', isAvailable: false }
  devices = {
    'com.apple.CoreSimulator.SimRuntime.iOS-18-0': [older],
    'com.apple.CoreSimulator.SimRuntime.iOS-26-2': [unavailable, newer],
    'com.apple.CoreSimulator.SimRuntime.watchOS-26-2': [{ ...older, udid: 'watch' }],
  }
  assert.equal(selectSimulator(devices), older)
  assert.equal(selectSimulator(devices, 'iPhone 17 Pro'), newer)
  assert.equal(selectSimulator(devices, 'newer'), newer)
  assert.throws(() => selectSimulator(devices, 'missing'), /No available iOS simulator matches/)
  older.state = 'Shutdown'
  assert.equal(selectSimulator(devices), newer)
  assert.throws(() => selectSimulator({}), /No iPhone simulator is available/)
})

test('discovers the macOS project, refreshes the popup and opens the app without changing the browser manifest', () => {
  const cwd = process.cwd()
  devSafari({ root })
  const build = calls.find(({ command }) => command == 'xcodebuild')
  assert.equal(build.options.cwd, root)
  assert.equal(
    build.args[build.args.indexOf('-project') + 1],
    path.join(root, 'safari/Renamed Extension.xcodeproj'),
  )
  assert.equal(build.args[build.args.indexOf('-scheme') + 1], 'Renamed Extension (macOS)')
  assert.equal(build.args[build.args.indexOf('-destination') + 1], 'platform=macOS')
  const app = path.join(root, '.scratch/safari-macos/Build/Products/Debug/Renamed Extension.app')
  assert.deepEqual(calls.at(-2).args, ['-f', app])
  assert.equal(calls.at(-1).command, 'open')
  assert.deepEqual(calls.at(-1).args, [app])
  assert.equal(
    fs.readFileSync(path.join(root, 'browser_action.html'), 'utf8'),
    '<body class="browserAction">Live options</body>',
  )
  assert.equal(
    fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'),
    'Current unpacked browser manifest',
  )
  assert.equal(process.cwd(), cwd)
})

test('reuses a booted iPhone and launches the bundle identifier read from the built app', () => {
  devices = {
    'com.apple.CoreSimulator.SimRuntime.iOS-26-2': [
      { name: 'iPhone 17 Pro', udid: 'booted', state: 'Booted', isAvailable: true },
    ],
  }
  devSafari({ root }, { platform: 'ios' })
  const build = calls.find(({ command }) => command == 'xcodebuild')
  assert.ok(build.args.includes('Renamed Extension (iOS)'))
  assert.ok(build.args.includes('platform=iOS Simulator,id=booted'))
  const simctl = calls.filter(({ command }) => command == 'xcrun').map(({ args }) => args)
  assert.equal(
    simctl.some((args) => args[1] == 'boot'),
    false,
  )
  assert.ok(simctl.some((args) => args[1] == 'bootstatus'))
  assert.deepEqual(
    simctl.find((args) => args[1] == 'install'),
    [
      'simctl',
      'install',
      'booted',
      path.join(
        root,
        '.scratch/safari-ios/Build/Products/Debug-iphonesimulator/Renamed Extension.app',
      ),
    ],
  )
  assert.deepEqual(simctl.at(-1), [
    'simctl',
    'launch',
    '--terminate-running-process',
    'booted',
    'dev.example.RenamedExtension',
  ])
})

test('an explicitly selected shutdown simulator is booted before installation', () => {
  devices = {
    'com.apple.CoreSimulator.SimRuntime.iOS-26-2': [
      { name: 'iPhone 17 Pro', udid: 'phone', state: 'Booted', isAvailable: true },
      { name: 'iPad Pro', udid: 'tablet', state: 'Shutdown', isAvailable: true },
    ],
  }
  devSafari({ root }, { platform: 'ios', device: 'iPad Pro' })
  const actions = calls.filter(({ command }) => command == 'xcrun').map(({ args }) => args)
  assert.deepEqual(
    actions.find((args) => args[1] == 'boot'),
    ['simctl', 'boot', 'tablet'],
  )
  assert.ok(
    actions.findIndex((args) => args[1] == 'boot') <
      actions.findIndex((args) => args[1] == 'install'),
  )
  assert.equal(actions.at(-1).at(-2), 'tablet')
})

test('build failures retain compiler output and stop before launching or installing', () => {
  buildError = true
  assert.throws(() => devSafari({ root }), /Safari build failed\. Full log:/)
  assert.equal(
    fs.readFileSync(path.join(root, '.scratch/safari-macos.log'), 'utf8'),
    'Useful compiler error\n',
  )
  assert.equal(console.error.mock.calls[0].arguments[0], 'Useful compiler error\n')
  assert.deepEqual(
    calls.map(({ command }) => command),
    ['xcodebuild'],
  )
})

test('invalid platforms, devices and ambiguous projects fail before generating or building', () => {
  assert.throws(() => devSafari({ root }, { platform: 'android' }), /Choose macos or ios/)
  assert.throws(() => devSafari({ root }, { device: 'phone' }), /only supported for iOS/)
  assert.throws(
    () => devSafari({ root }, { platform: 'ios', device: 'missing' }),
    /No available iOS simulator matches/,
  )
  fs.mkdirSync(path.join(root, 'safari/Other.xcodeproj'))
  assert.throws(() => devSafari({ root }), /exactly one.*found 2/)
  assert.equal(fs.existsSync(path.join(root, 'browser_action.html')), false)
  assert.equal(
    calls.some(({ command }) => command == 'xcodebuild'),
    false,
  )
})

test('non-macOS hosts get a clear error without running native commands', () => {
  Object.defineProperty(process, 'platform', { value: 'linux' })
  assert.throws(() => devSafari({ root }), /require macOS and Xcode/)
  assert.throws(() => archiveSafari({ root }), /require macOS and Xcode/)
  assert.equal(calls.length, 0)
})

test('archiveSafari creates clean Release archives for iOS and macOS with fresh DerivedData and sanity checks', () => {
  const archived = archiveSafari({ root }, { archivesDir })
  assert.equal(archived.length, 2)
  const xcodeCalls = calls.filter(({ command }) => command == 'xcodebuild')
  assert.equal(xcodeCalls.length, 2)
  assert.equal(
    xcodeCalls[0].args[xcodeCalls[0].args.indexOf('-scheme') + 1],
    'Renamed Extension (iOS)',
  )
  assert.equal(
    xcodeCalls[0].args[xcodeCalls[0].args.indexOf('-destination') + 1],
    'generic/platform=iOS',
  )
  assert.equal(xcodeCalls[0].args[xcodeCalls[0].args.indexOf('-configuration') + 1], 'Release')
  assert.equal(
    xcodeCalls[1].args[xcodeCalls[1].args.indexOf('-scheme') + 1],
    'Renamed Extension (macOS)',
  )
  assert.equal(
    xcodeCalls[1].args[xcodeCalls[1].args.indexOf('-destination') + 1],
    'generic/platform=macOS',
  )

  // Fresh temporary derivedData directories are cleaned up afterwards
  for (const call of xcodeCalls) {
    const derived = call.args[call.args.indexOf('-derivedDataPath') + 1]
    assert.equal(fs.existsSync(derived), false)
  }
  assert.equal(
    fs.readFileSync(path.join(root, 'browser_action.html'), 'utf8'),
    '<body class="browserAction">Live options</body>',
  )
  assert.equal(
    fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'),
    'Current unpacked browser manifest',
  )
})

test('archiveSafari dry-run reports planned archives without calling xcodebuild or writing files', () => {
  const archived = archiveSafari({ root }, { archivesDir, dryRun: true })
  assert.equal(archived.length, 2)
  assert.equal(calls.length, 0)
  assert.equal(fs.existsSync(path.join(root, 'browser_action.html')), false)
})

test('verifySafariArchive catches encryption flag, version mismatch, and missing popup', () => {
  const badEncryption = path.join(archivesDir, '2026-12-24', 'BadEnc.xcarchive')
  createFakeArchive(badEncryption, { platform: 'ios', encryption: true })
  assert.throws(
    () =>
      verifySafariArchive(badEncryption, { version: '1.2.3', buildNumber: '42', platform: 'ios' }),
    /ITSAppUsesNonExemptEncryption/,
  )

  const badManifest = path.join(archivesDir, '2026-12-24', 'BadManifest.xcarchive')
  createFakeArchive(badManifest, { platform: 'macos', manifestVersion: '1.2.2' })
  assert.throws(
    () =>
      verifySafariArchive(badManifest, { version: '1.2.3', buildNumber: '42', platform: 'macos' }),
    /manifest\.json version mismatch/,
  )

  const missingPopup = path.join(archivesDir, '2026-12-24', 'NoPopup.xcarchive')
  createFakeArchive(missingPopup, { platform: 'ios', includePopup: false })
  assert.throws(
    () =>
      verifySafariArchive(missingPopup, {
        version: '1.2.3',
        buildNumber: '42',
        platform: 'ios',
        requirePopup: true,
      }),
    /browser_action\.html not found/,
  )
  // Extensions without options.html do not require browser_action.html
  assert.equal(
    verifySafariArchive(missingPopup, { version: '1.2.3', buildNumber: '42', platform: 'ios' })
      .version,
    '1.2.3',
  )
})

test('findSafariArchive returns the newest matching archive and recordArchiveDistribution writes when absent', () => {
  const older = path.join(
    archivesDir,
    '2026-12-23',
    'Renamed Extension (iOS) 2026-12-23 10.00.00.xcarchive',
  )
  const newer = path.join(
    archivesDir,
    '2026-12-24',
    'Renamed Extension (iOS) 2026-12-24 10.00.00.xcarchive',
  )
  createFakeArchive(older, { platform: 'ios' })
  plistMap.get(path.join(older, 'Info.plist')).CreationDate = '2026-12-23T01:00:00Z'
  createFakeArchive(newer, { platform: 'ios' })
  plistMap.get(path.join(newer, 'Info.plist')).CreationDate = '2026-12-24T05:00:00Z'

  const found = findSafariArchive(root, 'ios', { archivesDir })
  assert.equal(found.archivePath, newer)

  assert.equal(
    recordArchiveDistribution(newer, {
      adamId: '6478456678',
      teamId: '2RDKJDLNY8',
      buildNumber: '42',
    }),
    true,
  )
  const appendCall = calls.find(
    ({ command, args }) =>
      command == 'xcrun' && args[0] == 'python3' && args[2].includes('setdefault("Distributions"'),
  )
  assert.ok(appendCall)
  const written = JSON.parse(appendCall.options.input)
  assert.equal(written.adamId, '6478456678')
  assert.equal(written.uploadedBuildNumber, '42')

  // If Distributions already records a successful upload for this build, do nothing
  plistMap.get(path.join(newer, 'Info.plist')).Distributions = [
    { destination: 'upload', uploadedBuildNumber: '42', uploadEvent: { state: 'success' } },
  ]
  assert.equal(
    recordArchiveDistribution(newer, {
      adamId: '6478456678',
      teamId: '2RDKJDLNY8',
      buildNumber: '42',
    }),
    false,
  )
})

test('CLI documents Safari and rejects unsupported combinations before doing work', () => {
  const cli = fileURLToPath(new URL('../bin/soext.mjs', import.meta.url))
  const run = (...args) =>
    execFileSync(process.execPath, [cli, ...args, '--root', root], {
      encoding: 'utf8',
      stdio: 'pipe',
    })
  assert.match(run('--help'), /soext safari \[macos\|ios\]/)
  assert.match(run('--help'), /soext publish/)
  for (const [args, message] of [
    [['safari', '--dry-run'], /not supported for safari/],
    [['safari', 'android'], /Choose macos or ios/],
    [['safari', '--device', 'phone'], /only supported for iOS/],
    [['build', '--device', 'phone'], /requires safari ios/],
    [['safari', 'ios', 'extra'], /Unknown or incomplete command/],
    [['prepare', '--mv', '3', '--safari'], /require build/],
    [['build', '--draft'], /require publish/],
  ])
    assert.throws(() => run(...args), message)
  assert.equal(fs.existsSync(path.join(root, 'browser_action.html')), false)
})

test('prepareSafariLocales merges safari/locales.json over _locales, prunes stale locales, and respects dry-run', () => {
  assert.deepEqual(prepareSafariLocales({ root }), [])
  writeFile(path.join(root, '_locales/en/messages.json'), {
    extensionName: { message: 'Control Panel for YouTube', description: 'Name' },
    untouched: { message: 'Keep me' },
  })
  writeFile(path.join(root, '_locales/ja/messages.json'), {
    extensionName: { message: 'コントロールパネル for YouTube' },
  })
  writeFile(path.join(root, 'safari/locales.json'), {
    extensionName: {
      en: 'Control Panel for Tube',
      ja: 'コントロールパネル for Tube',
    },
  })
  writeFile(path.join(root, 'safari/Shared (Extension)/Resources/_locales/stale/messages.json'), {})

  const dry = prepareSafariLocales({ root, dryRun: true })
  assert.equal(dry.length, 3)
  assert.equal(
    fs.existsSync(path.join(root, 'safari/Shared (Extension)/Resources/_locales/en/messages.json')),
    false,
  )

  const changed = prepareSafariLocales({ root })
  assert.equal(changed.length, 3)
  assert.deepEqual(
    JSON.parse(
      fs.readFileSync(
        path.join(root, 'safari/Shared (Extension)/Resources/_locales/en/messages.json'),
        'utf8',
      ),
    ),
    {
      extensionName: { message: 'Control Panel for Tube', description: 'Name' },
      untouched: { message: 'Keep me' },
    },
  )
  assert.equal(
    JSON.parse(
      fs.readFileSync(
        path.join(root, 'safari/Shared (Extension)/Resources/_locales/ja/messages.json'),
        'utf8',
      ),
    ).extensionName.message,
    'コントロールパネル for Tube',
  )
  assert.equal(
    fs.existsSync(path.join(root, 'safari/Shared (Extension)/Resources/_locales/stale')),
    false,
  )
  // Second run is idempotent
  assert.deepEqual(prepareSafariLocales({ root }), [])
  // Root _locales stays untouched
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(root, '_locales/en/messages.json'), 'utf8')).extensionName
      .message,
    'Control Panel for YouTube',
  )
})

test('devSafari and archiveSafari generate Safari locales and reject stale ../../../_locales references', () => {
  writeFile(path.join(root, '_locales/en/messages.json'), {
    extensionName: { message: 'Original Name' },
  })
  writeFile(path.join(root, 'safari/locales.json'), {
    extensionName: { en: 'Safari Name' },
  })
  const pbxprojPath = path.join(root, 'safari/Renamed Extension.xcodeproj/project.pbxproj')
  const basePbx = fs.readFileSync(pbxprojPath, 'utf8')

  fs.writeFileSync(pbxprojPath, `${basePbx}path = ../../../_locales;\n`)
  assert.throws(() => devSafari({ root }), /still references \.\.\/\.\.\/\.\.\/_locales/)
  assert.throws(() => archiveSafari({ root }, { archivesDir }), /still references/)
  assert.equal(calls.length, 0)

  fs.writeFileSync(pbxprojPath, `${basePbx}path = _locales;\n`)
  devSafari({ root })
  assert.equal(
    JSON.parse(
      fs.readFileSync(
        path.join(root, 'safari/Shared (Extension)/Resources/_locales/en/messages.json'),
        'utf8',
      ),
    ).extensionName.message,
    'Safari Name',
  )
})

test('setSafariStatusBar overrides or clears status bar on booted simulators', () => {
  devices = {
    'com.apple.CoreSimulator.SimRuntime.iOS-26-2': [
      { name: 'iPhone 17 Pro Max', udid: 'phone', state: 'Booted', isAvailable: true },
      { name: 'iPad Pro 13-inch', udid: 'ipad', state: 'Booted', isAvailable: true },
      { name: 'iPhone 13', udid: 'off', state: 'Shutdown', isAvailable: true },
    ],
  }
  assert.equal(setSafariStatusBar().length, 2)
  let simctl = calls.filter(({ command }) => command == 'xcrun').map(({ args }) => args)
  assert.ok(
    simctl.some((args) => args[1] == 'status_bar' && args[2] == 'phone' && args[3] == 'override'),
  )
  assert.ok(
    simctl.some((args) => args[1] == 'status_bar' && args[2] == 'ipad' && args[3] == 'override'),
  )

  calls = []
  assert.equal(setSafariStatusBar({ device: 'iPhone 17 Pro Max', clear: true }).length, 1)
  simctl = calls.filter(({ command }) => command == 'xcrun').map(({ args }) => args)
  assert.deepEqual(simctl.at(-1), ['simctl', 'status_bar', 'phone', 'clear'])

  assert.throws(() => setSafariStatusBar({ device: 'iPhone 13' }), /is not booted/)
})

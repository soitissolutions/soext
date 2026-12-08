import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, mock, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { devSafari } from '../index.mjs'
import { selectSimulator } from '../safari.mjs'

const execFileSync = childProcess.execFileSync
const hostPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
let root
let calls
let devices
let buildError

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'soext-safari-'))
  fs.mkdirSync(path.join(root, 'safari', 'Renamed Extension.xcodeproj'), { recursive: true })
  fs.writeFileSync(path.join(root, 'options.html'), '<body>Live options</body>')
  fs.writeFileSync(path.join(root, 'manifest.json'), 'Current unpacked browser manifest')
  Object.defineProperty(process, 'platform', { value: 'darwin' })
  calls = []
  devices = {}
  buildError = false
  mock.method(console, 'log', () => {})
  mock.method(console, 'error', () => {})
  mock.method(childProcess, 'execFileSync', (command, args, options) => {
    calls.push({ command, args, options })
    if (command == 'xcrun' && args[1] == 'list') return JSON.stringify({ devices })
    if (command == '/usr/libexec/PlistBuddy') return 'dev.example.RenamedExtension\n'
    if (command == 'xcodebuild' && buildError) {
      fs.writeSync(options.stdio[1], 'Useful compiler error\n')
      throw new Error('xcodebuild failed')
    }
    return ''
  })
})

afterEach(() => {
  mock.restoreAll()
  Object.defineProperty(process, 'platform', hostPlatform)
  fs.rmSync(root, { recursive: true, force: true })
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
  assert.equal(calls.length, 0)
})

test('CLI documents Safari and rejects unsupported combinations before doing work', () => {
  const cli = fileURLToPath(new URL('../bin/soext.mjs', import.meta.url))
  const run = (...args) =>
    execFileSync(process.execPath, [cli, ...args, '--root', root], {
      encoding: 'utf8',
      stdio: 'pipe',
    })
  assert.match(run('--help'), /soext safari \[macos\|ios\]/)
  for (const [args, message] of [
    [['safari', '--dry-run'], /not supported for safari/],
    [['safari', 'android'], /Choose macos or ios/],
    [['safari', '--device', 'phone'], /only supported for iOS/],
    [['build', '--device', 'phone'], /requires safari ios/],
    [['safari', 'ios', 'extra'], /Unknown or incomplete command/],
  ])
    assert.throws(() => run(...args), message)
  assert.equal(fs.existsSync(path.join(root, 'browser_action.html')), false)
})

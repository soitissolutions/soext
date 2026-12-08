import childProcess from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

import { createPopup } from './project.mjs'

export function findSafariProject(root) {
  const directory = path.join(root, 'safari')
  const projects = fs
    .readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.endsWith('.xcodeproj'))
  if (projects.length != 1)
    throw new Error(`Expected exactly one .xcodeproj in safari/, found ${projects.length}`)
  return path.join(directory, projects[0].name)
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
 * Build and launch the Safari app using the extension's existing Xcode project.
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

  createPopup({ root })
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

import fs from 'node:fs'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'

import yazl from 'yazl'

import { readTargetManifest } from './manifest.mjs'
import { preparationContents, selectFiles } from './project.mjs'
import { archiveSafari, hasSafariProject, SAFARI_PLATFORMS } from './safari.mjs'

export function zipArchivePath(project, mv, version) {
  const { root, config } = project
  if (!/^[a-z0-9_-]+$/i.test(config.archiveName ?? ''))
    throw new Error('Configure a plain archiveName')
  const targetVersion = version ?? readTargetManifest(root, mv).version
  return path.resolve(root, 'dist', `${config.archiveName}-${targetVersion}.mv${mv}.zip`)
}

/**
 * Builds release artifacts: MV2 + MV3 ZIPs and Safari release archives (when safari/ exists on macOS).
 * Pass `zips`, `mv`, or `safari` to restrict which targets are built.
 * @param {{root: string, config: any}} project
 * @param {{
 *   mv?: 2 | 3,
 *   zips?: boolean,
 *   safari?: boolean,
 *   platform?: import('./safari.mjs').SafariPlatform,
 *   dryRun?: boolean,
 *   overwrite?: boolean,
 *   archivesDir?: string,
 * }} [options]
 */
export async function build(
  project,
  {
    mv,
    zips = false,
    safari = false,
    platform,
    dryRun = false,
    overwrite = false,
    archivesDir,
  } = {},
) {
  const { root, config } = project
  if (zips && mv != null) throw new Error('Use either --zips or --mv, not both')
  if (platform && !safari) throw new Error('--platform requires --safari')
  if (platform && !SAFARI_PLATFORMS.includes(platform)) throw new Error('Choose macos or ios.')

  const explicitTarget = zips || mv != null || safari
  const buildZips = !explicitTarget || zips || mv != null
  const buildSafari = safari || (!explicitTarget && hasSafariProject(root))

  const archives = []
  if (buildZips) {
    if (!/^[a-z0-9_-]+$/i.test(config.archiveName ?? ''))
      throw new Error('Configure a plain archiveName')
    for (const version of mv == null ? [2, 3] : [mv]) {
      const manifest = readTargetManifest(root, version)
      if (!/^\d+(?:\.\d+){0,3}$/.test(manifest.version))
        throw new Error(`Invalid extension version: ${manifest.version}`)
      const output = zipArchivePath(project, version, manifest.version)
      const contents = preparationContents(project, version)
      const files = selectFiles(project, contents)
      archives.push(output)
      if (dryRun) {
        console.log(`Would build ${output}\n${files.join('\n')}`)
        continue
      }
      fs.mkdirSync(path.dirname(output), { recursive: true })
      // Build beside the destination, preserving an existing archive on failure
      const temporary = fs.mkdtempSync(path.join(path.dirname(output), '.soext-'))
      const archive = path.join(temporary, 'extension.zip')
      const zip = new yazl.ZipFile()
      try {
        const completed = pipeline(zip.outputStream, fs.createWriteStream(archive))
        zip.on('error', (error) => zip.outputStream.destroy(error))
        for (const file of files) {
          if (contents.has(file)) zip.addBuffer(contents.get(file), file)
          else zip.addFile(path.join(root, file), file)
        }
        zip.end()
        await completed
        if (overwrite) fs.copyFileSync(archive, output)
        else fs.copyFileSync(archive, output, fs.constants.COPYFILE_EXCL)
      } finally {
        fs.rmSync(temporary, { recursive: true, force: true })
      }
      console.log(`Built: ${output}`)
    }
  }

  if (buildSafari) {
    if (!safari && process.platform != 'darwin') {
      console.log('Skipping Safari archives (requires macOS and Xcode)')
    } else {
      const platforms = platform ? [platform] : SAFARI_PLATFORMS
      archives.push(...archiveSafari(project, { platforms, dryRun, archivesDir }))
    }
  }

  return archives
}

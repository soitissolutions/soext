import fs from 'node:fs'
import path from 'node:path'

/** @returns {value is Record<string, any>} */
function isObject(value) {
  return value != null && typeof value == 'object' && !Array.isArray(value)
}

function readMessages(file) {
  const messages = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (!isObject(messages)) throw new Error(`Expected a messages object in ${file}`)
  return messages
}

function saveChanges(changes, dryRun) {
  const changedFiles = []
  for (const [file, messages] of changes) {
    const output = `${JSON.stringify(messages, null, 2)}\n`
    if (output == fs.readFileSync(file, 'utf8')) continue
    changedFiles.push(file)
    if (!dryRun) fs.writeFileSync(file, output, 'utf8')
  }
  return changedFiles
}

function sortMessages(messages) {
  const entries = Object.entries(messages).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return Object.fromEntries(entries)
}

export function readLocaleCatalogs(localesDir) {
  const catalogs = new Map()
  for (const entry of fs
    .readdirSync(localesDir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue
    const file = path.join(localesDir, entry.name, 'messages.json')
    if (!fs.existsSync(file)) continue
    catalogs.set(entry.name, readMessages(file))
  }
  return catalogs
}

/**
 * Validates and merges key-first translations onto locale catalogs without touching disk.
 * @param {Map<string, Record<string, any>>} catalogs
 * @param {Record<string, Record<string, unknown>>} translations
 * @returns {{merged: Map<string, Record<string, any>>, touched: Set<string>}}
 */
export function mergeLocaleCatalogs(catalogs, translations) {
  if (!isObject(translations)) throw new Error('Expected a translations object')
  const merged = new Map([...catalogs].map(([locale, messages]) => [locale, { ...messages }]))
  const touched = new Set()
  for (const [key, entry] of Object.entries(translations)) {
    if (!key || !isObject(entry)) throw new Error(`Invalid translations for ${key}`)
    let locales = entry
    let shared = {}
    if (Object.hasOwn(entry, 'message')) {
      const { message, ...metadata } = entry
      if (!isObject(message)) throw new Error(`Expected a message locale map for ${key}`)
      for (const field of Object.keys(metadata)) {
        if (!['description', 'placeholders'].includes(field)) {
          throw new Error(`Unknown shared message field: ${key}.${field}`)
        }
      }
      if (Object.hasOwn(metadata, 'description') && typeof metadata.description != 'string') {
        throw new Error(`Expected a description string for ${key}`)
      }
      if (Object.hasOwn(metadata, 'placeholders')) {
        if (
          !isObject(metadata.placeholders) ||
          Object.values(metadata.placeholders).some(
            (placeholder) => !isObject(placeholder) || typeof placeholder.content != 'string',
          )
        )
          throw new Error(`Expected placeholder objects with content strings for ${key}`)
      }
      locales = message
      shared = metadata
    }
    for (const [locale, message] of Object.entries(locales)) {
      if (!/^[a-zA-Z0-9_-]+$/.test(locale)) throw new Error(`Invalid locale: ${locale}`)
      const update = typeof message == 'string' ? { message } : message
      if (!isObject(update) || typeof update.message != 'string') {
        throw new Error(`Expected a string or message object for ${key}.${locale}`)
      }
      const messages = merged.get(locale)
      if (!messages) throw new Error(`Unknown locale in translations: ${locale}`)
      // A computed property also safely handles keys such as __proto__
      merged.set(locale, { ...messages, [key]: { ...messages[key], ...shared, ...update } })
      touched.add(locale)
    }
  }
  for (const [locale, messages] of merged) merged.set(locale, sortMessages(messages))
  return { merged, touched }
}

/**
 * Merges message-first translations into an extension's locale files.
 * Validates every update and reads every affected file before writing any changes.
 * @param {Record<string, Record<string, unknown>>} translations
 * @param {{root?: string, dryRun?: boolean}} [options]
 * @returns {string[]} Changed file paths (also returned during a dry run).
 */
export function updateLocaleMessages(translations, { root = process.cwd(), dryRun = false } = {}) {
  const localesDir = path.resolve(root, '_locales')
  const catalogs = readLocaleCatalogs(localesDir)
  const { merged, touched } = mergeLocaleCatalogs(catalogs, translations)
  const changes = new Map()
  for (const locale of touched) {
    changes.set(path.join(localesDir, locale, 'messages.json'), merged.get(locale))
  }
  return saveChanges(changes, dryRun)
}

/**
 * Removes keys across existing locales, preserving the order of remaining keys.
 * @param {string[]} keys
 * @param {{root?: string, dryRun?: boolean}} [options]
 * @returns {string[]} Changed file paths (also returned during a dry run).
 */
export function removeLocaleMessages(keys, { root = process.cwd(), dryRun = false } = {}) {
  if (!Array.isArray(keys) || !keys.length || keys.some((key) => typeof key != 'string' || !key)) {
    throw new Error('Provide at least one message key to remove')
  }
  const locales = path.resolve(root, '_locales')
  const changes = new Map()
  for (const locale of fs
    .readdirSync(locales, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))) {
    if (!locale.isDirectory()) continue
    const file = path.join(locales, locale.name, 'messages.json')
    const messages = readMessages(file)
    if (!keys.some((key) => Object.hasOwn(messages, key))) continue
    for (const key of keys) delete messages[key]
    changes.set(file, messages)
  }
  return saveChanges(changes, dryRun)
}

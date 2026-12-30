## Commands

```sh
soext --help

# Generates browser_action.html from options.html
soext popup
soext popup --watch # Regenerate whenever options.html changes

# Prepares this directory to load as an unpacked extension
soext prepare --mv 2
soext prepare --mv 3
soext prepare --mv 3 --local # Add localhost access for Extensions Pro development

# Packages MV2 & MV3 ZIPs in dist/ and (on macOS with safari/) Safari release archives
soext build
soext build --zips
soext build --mv 3 --overwrite
soext build --safari
soext build --safari --platform ios

# Publishes the current version to configured stores (auto-building missing artifacts)
soext publish
soext publish --dry-run
soext publish --draft # Uploads and stages without submitting for review
soext publish --store firefox
soext publish --store firefox,chrome,edge

# Removes generated unpacked files
soext clean

# Updates version numbers and bumps Xcode build numbers
soext version patch
soext version minor
soext version major
soext version 1.2.3

# Updates _locales/<lang>/messages.json from a translations file (see format below)
# Defaults to scripts/translations.json
soext locales update
soext locales update scripts/translations.json
soext locales remove obsoleteKey anotherObsoleteKey # Removes keys
soext locales safari # Merges safari/locales.json into safari/Shared (Extension)/Resources/_locales

# Merges translations files (see format below)
soext translations merge translations.json scripts/locales/base-locales.json

# --dry-run checks changes without writing anything
soext build --mv 3 --dry-run
soext version patch --dry-run
soext translations merge translations.json scripts/locales/base-locales.json --dry-run

# --root specifies another extension directory
soext prepare --mv 3 --root ../my-extension

# Serves the live options page at http://127.0.0.1:5011/
# http://127.0.0.1:5011/browser_action.html to preview the popup version
# http://127.0.0.1:5011/?lang=ja to set a language
# http://127.0.0.1:5011/?safari=1 to apply safari/locales.json overrides
# http://127.0.0.1:5011/?reset=1 to clear preview settings
soext preview options
soext preview options --port 5012 --host 0.0.0.0

# Builds and opens the Safari development app
soext safari
soext safari ios
soext safari ios --device "iPhone 17 Pro" # Simulator name or UDID
soext safari status-bar # Sets clean 9:41 status bar on booted simulators (--clear to reset)

# Previews and renders promo/store screenshots from promo.json
soext preview promo
soext promo build
soext promo build --target iphone --locale en --dry-run

# Use addons-linter to validate extension ZIPs if needed
npx addons-linter dist/my_extension-1.2.3.mv2.zip
```

## Extension repo conventions

### Expected files

```text
_locales/<lang>/messages.json                     # WebExtension locale messages
manifest.mv3.json                                 # Base manifest and version
manifest.firefox.json                             # Firefox-specific MV2 overrides
options.html                                      # Shared options/popup HTML (optional)
RELEASE_NOTES.md                                  # Required for Firefox/App Store publishing
safari/<name>.xcodeproj/project.pbxproj           # Single Xcode project under safari/
safari/locales.json                               # Optional Safari-only locale overrides (key-first)
safari/Shared (Extension)/Resources/manifest.json # Required when safari/ exists
```

`soext safari` expects `<name> (macOS)` / `<name> (iOS)` schemes and a
`<name>.app` product matching the Xcode project name.

### Generated files

Preparation and ZIP builds generate `browser_action.html` from `options.html`
only when the target manifest's `action.default_popup` (MV3) or
`browser_action.default_popup` (MV2) references `browser_action.html`.

```text
browser_action.html                               # Popup
dist/                                             # Extension ZIP archives
manifest.json                                     # Final manifest for extension version
safari/Shared (Extension)/Resources/_locales/     # Generated when safari/locales.json exists
```

### manifest.firefox.json

Firefox-specific fields which are merged after converting `manifest.mv3.json` to
MV2 (background worker, action, host permissions, web-accessible resources...):

```json
{
  "browser_action": { "browser_style": true },
  "browser_specific_settings": {
    "gecko": { "id": "my-extension@example.com", "strict_min_version": "128.0" },
    "gecko_android": { "strict_min_version": "128.0" }
  },
  "options_ui": { "browser_style": true }
}
```

### soext.config.mjs

```js
export default {
  // ZIP filename prefix
  archiveName: 'my_extension',
  // Allowlist of files to include in extension ZIP archives
  files: [
    '_locales/*/messages.json',
    'background.js',
    'browser_action.html', // Generated from options.html
    'content.js',
    'icons/icon16.png',
    'manifest.json', // Generated from the manifest version being built
    'options.css',
    'options.html',
    'options.js',
  ],
  // Optional - preview also works without this block
  preview: {
    // Storage namespace - defaults to archiveName
    id: 'my-extension-preview',
    // URL parameters can set stored preferences before the options page starts
    parameters: {
      // ?style=ios saves { optionsStyle: 'ios' } in preview storage
      style: 'optionsStyle',
      // ?layout=mobile saves { lastLayout: 'mobile' } in preview storage
      layout: 'lastLayout',
    },
    // Optional server-side hook
    // Return manifest, storageGroup or urlParams
    // configure: async ({ root, params, manifest }) => ({ manifest }),
  },
  // Optional store publishing configuration
  publish: {
    // Firefox AMO reads browser_specific_settings.gecko.id from manifest.firefox.json
    // (optional: firefox: false, or firefox: { channel: 'listed', defaultLocale: 'en-US' })
    chrome: {
      extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      // publishType: 'DEFAULT_PUBLISH', // or 'STAGED_PUBLISH'
    },
    edge: {
      productId: '00000000-0000-0000-0000-000000000000',
    },
    apple: {
      appId: '1234567890',
      locales: ['en', 'ja'],
      // releaseType: 'AFTER_APPROVAL', // or 'MANUAL'
    },
  },
}
```

### RELEASE_NOTES.md

Provides changelogs for extension stores which need them when publishing new versions.

```markdown
# 1.2.3

## en
• Summary of changes

## ja
• 変更の概要
```

The `# <version>` heading must match `manifest.mv3.json`.

Section text is sent verbatim to both Firefox AMO (`en` maps to `en-US`, or
`publish.firefox.defaultLocale`) and the App Store (matches exact regional
codes first, then falls back to the base language so `en` matches `en-AU`,
`en-US`, `en-GB`, etc.).

## Publishing credentials

Provide `~/.config/soext/credentials.json` (override with `--credentials` or
`SOEXT_CREDENTIALS`, or use `AMO_*`, `CWS_*`, `EDGE_*`, `ASC_*` environment
variables):

```json
{
  "firefox": {
    "apiKey": "user:...",
    "apiSecret": "..."
  },
  "chrome": {
    "publisherId": "...",
    "serviceAccountKeyPath": "~/.config/soext/chrome-service-account.json"
  },
  "edge": {
    "clientId": "...",
    "apiKey": "..."
  },
  "apple": {
    "keyId": "XXXXXXXXXX",
    "issuerId": "00000000-0000-0000-0000-000000000000",
    "privateKeyPath": "~/.config/soext/AuthKey_XXXXXXXXXX.p8"
  }
}
```

## Translations file format

Key-first format for working with locale messages:

```json
{
  "greeting": {
    "en": "Hello",
    "ja": "こんにちは"
  },
  "farewell": {
    "en": "Goodbye",
    "ja": "さようなら"
  }
}
```

Shared placeholders for `soext locales update`:

```json
{
  "selectedKeys": {
    "message": {
      "en": "Selected: $KEYS$",
      "ja": "選択済み: $KEYS$"
    },
    "placeholders": {
      "KEYS": { "content": "$1" }
    }
  }
}
```

## JavaScript API

Using exported functions in project-specific scripts:

```js
import { build, loadProject } from '@soitis/soext'

let project = await loadProject('/path/to/extension')
await build(project, { mv: 3 })
```

```js
import { devSafari } from '@soitis/soext'

// Run any extension-specific Safari preparation first
devSafari({ root: '/path/to/extension' }, { platform: 'ios', device: 'iPhone 17 Pro' })
```

## Local development

```sh
# In this repo
npm install
npm test

# In extension repos
npm install --save-dev --install-links=false --package-lock=false ../soext
```

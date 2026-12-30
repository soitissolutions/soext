import childProcess from 'node:child_process'
import fs from 'node:fs'
import { readFile, realpath } from 'node:fs/promises'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
}

const DEFAULT_THEME = {
  background: '#ffffff',
  titleColor: '#111827',
  subtitleColor: '#4b5563',
  fontFamily:
    "-apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Hiragino Sans', 'Yu Gothic', sans-serif",
}

const CHROME_CANDIDATES = [
  process.env.SOEXT_CHROME,
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean)

function isObject(value) {
  return value != null && typeof value == 'object' && !Array.isArray(value)
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

/**
 * Loads and validates a promo screenshot config (defaults to promo.json).
 * @param {{root?: string, configPath?: string}} [options]
 */
export function loadPromoConfig({ root = process.cwd(), configPath = 'promo.json' } = {}) {
  root = path.resolve(root)
  const resolvedConfig = path.resolve(root, configPath)
  const baseDir = path.dirname(resolvedConfig)
  const raw = JSON.parse(fs.readFileSync(resolvedConfig, 'utf8'))
  if (!isObject(raw)) throw new Error(`Expected a promo config object in ${resolvedConfig}`)
  if (!isObject(raw.targets) || !Object.keys(raw.targets).length) {
    throw new Error(`Expected at least one target in ${resolvedConfig}`)
  }

  let translations = {}
  if (raw.translations) {
    const translationsPath = path.resolve(baseDir, raw.translations)
    translations = JSON.parse(fs.readFileSync(translationsPath, 'utf8'))
    if (!isObject(translations)) {
      throw new Error(`Expected a translations object in ${translationsPath}`)
    }
  }

  const defaultLocales = Array.isArray(raw.locales) && raw.locales.length ? raw.locales : ['en']
  const theme = { ...DEFAULT_THEME, ...(isObject(raw.theme) ? raw.theme : {}) }

  const targets = {}
  for (const [targetId, target] of Object.entries(raw.targets)) {
    if (!isObject(target)) throw new Error(`Invalid promo target: ${targetId}`)
    if (!Number.isInteger(target.width) || target.width <= 0) {
      throw new Error(`Target "${targetId}" requires a positive integer width`)
    }
    if (!Number.isInteger(target.height) || target.height <= 0) {
      throw new Error(`Target "${targetId}" requires a positive integer height`)
    }
    if (!Array.isArray(target.shots) || !target.shots.length) {
      throw new Error(`Target "${targetId}" requires a non-empty shots array`)
    }
    const locales =
      Array.isArray(target.locales) && target.locales.length ? target.locales : defaultLocales
    targets[targetId] = {
      id: targetId,
      ...target,
      locales,
      theme: { ...theme, ...(isObject(target.theme) ? target.theme : {}) },
      presets: isObject(target.presets) ? target.presets : {},
      flatten: target.flatten !== false,
    }
  }

  return { root: baseDir, configPath: resolvedConfig, theme, translations, targets }
}

function resolveText(value, locale, translations) {
  if (value == null) return ''
  if (typeof value == 'string') {
    const entry = translations[value]
    if (isObject(entry)) {
      return entry[locale] ?? entry.en ?? Object.values(entry)[0] ?? ''
    }
    return value
  }
  if (isObject(value)) {
    return value[locale] ?? value.en ?? Object.values(value)[0] ?? ''
  }
  return ''
}

function resolveImagePath(image, locale) {
  if (!image) return null
  if (typeof image == 'string') return image.replaceAll('{locale}', locale)
  if (isObject(image)) return image[locale] ?? image.en ?? Object.values(image)[0] ?? null
  return null
}

function resolveItems(items, presets, locale) {
  if (!Array.isArray(items)) return []
  const resolved = []
  for (const item of items) {
    if (typeof item == 'string') {
      const preset = presets[item]
      if (!preset) throw new Error(`Unknown promo preset: ${item}`)
      if (Array.isArray(preset)) {
        for (const [index, entry] of preset.entries()) {
          if (entry.locale && entry.locale != locale) continue
          resolved.push({ ...entry, _label: `${item}[${index}]` })
        }
      } else {
        if (preset.locale && preset.locale != locale) continue
        resolved.push({ ...preset, _label: item })
      }
    } else if (isObject(item)) {
      if (item.locale && item.locale != locale) continue
      if (item.preset) {
        const preset = presets[item.preset]
        if (!preset || Array.isArray(preset))
          throw new Error(`Unknown promo preset: ${item.preset}`)
        resolved.push({ ...preset, ...item, _label: item.preset })
      } else {
        resolved.push(item)
      }
    }
  }
  return resolved
}

export function resolveOutputPath(config, target, shot, locale) {
  const pattern =
    shot.output ?? target.output ?? `out/${target.id}/{locale}/${target.id}-{shot}-{locale}.png`
  const relative = pattern
    .replaceAll('{target}', target.id)
    .replaceAll('{locale}', locale)
    .replaceAll('{shot}', shot.id)
  return path.resolve(config.root, relative)
}

/**
 * Expands a loaded promo config into concrete render jobs, optionally filtered.
 * @param {ReturnType<typeof loadPromoConfig>} config
 * @param {{target?: string, locale?: string, shot?: string}} [filter]
 */
export function listPromoJobs(
  config,
  { target: targetFilter, locale: localeFilter, shot: shotFilter } = {},
) {
  const jobs = []
  for (const target of Object.values(config.targets)) {
    if (targetFilter && target.id != targetFilter) continue
    for (const locale of target.locales) {
      if (localeFilter && locale != localeFilter) continue
      for (const shot of target.shots) {
        if (shotFilter && shot.id != shotFilter) continue
        const image = resolveImagePath(shot.image, locale)
        const imageFile = image ? path.resolve(config.root, image) : null
        jobs.push({
          targetId: target.id,
          target,
          locale,
          shotId: shot.id,
          shot,
          title: resolveText(shot.title, locale, config.translations),
          subtitle: resolveText(shot.subtitle, locale, config.translations),
          image,
          imageFile,
          imageExists: imageFile ? fs.existsSync(imageFile) : false,
          output: resolveOutputPath(config, target, shot, locale),
          masks: resolveItems(
            [...(target.masks ?? []), ...(shot.masks ?? [])],
            target.presets,
            locale,
          ),
          overlays: resolveItems(
            [...(target.overlays ?? []), ...(shot.overlays ?? [])],
            target.presets,
            locale,
          ),
          crop: shot.crop ?? target.crop ?? null,
        })
      }
    }
  }
  return jobs
}

function renderShotMarkup(job, { assetBase = '/asset/' } = {}) {
  const { target, shot, title, subtitle, image, masks, overlays, crop } = job
  const theme = { ...target.theme, ...(isObject(shot.theme) ? shot.theme : {}) }
  const header = {
    top: 72,
    titleSize: 84,
    subtitleSize: 44,
    gap: 20,
    paddingX: 80,
    align: 'center',
    ...target.header,
    ...(isObject(shot.header) ? shot.header : {}),
  }
  const device = {
    top: 340,
    width: Math.round(target.width * 0.88),
    radius: 24,
    shadow: '0 28px 80px rgba(0, 0, 0, 0.22)',
    ...target.device,
    ...(isObject(shot.device) ? shot.device : {}),
  }

  const assetUrl = (rel) => `${assetBase}${rel.split('/').map(encodeURIComponent).join('/')}`
  const bezelUrl = device.bezel ? assetUrl(device.bezel) : null
  const imageUrl = image ? assetUrl(image) : null

  const payload = {
    width: target.width,
    height: target.height,
    locale: job.locale,
    imageUrl,
    imageExists: job.imageExists,
    bezelUrl,
    device,
    crop,
    masks,
    overlays,
  }

  return `<!DOCTYPE html>
<html lang="${escapeHtml(job.locale)}">
<head>
<meta charset="utf-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: ${target.width}px;
    height: ${target.height}px;
    overflow: hidden;
    background: ${theme.background};
    font-family: ${theme.fontFamily};
    -webkit-font-smoothing: antialiased;
    text-rendering: optimizeLegibility;
  }
  .canvas {
    position: relative;
    width: ${target.width}px;
    height: ${target.height}px;
    overflow: hidden;
    background: ${theme.background};
  }
  .header {
    position: absolute;
    top: ${header.top}px;
    left: ${header.paddingX}px;
    right: ${header.paddingX}px;
    text-align: ${header.align};
    display: flex;
    flex-direction: column;
    gap: ${header.gap}px;
    z-index: 2;
  }
  .title {
    font-size: ${header.titleSize}px;
    font-weight: ${header.titleWeight ?? 700};
    line-height: ${header.titleLineHeight ?? 1.12};
    letter-spacing: ${header.titleLetterSpacing ?? '-0.02em'};
    color: ${theme.titleColor};
    white-space: pre-line;
  }
  .subtitle {
    font-size: ${header.subtitleSize}px;
    font-weight: ${header.subtitleWeight ?? 400};
    line-height: ${header.subtitleLineHeight ?? 1.28};
    color: ${theme.subtitleColor};
    white-space: pre-line;
  }
  .device-wrap {
    position: absolute;
    left: 50%;
    top: ${device.top}px;
    width: ${device.width}px;
    transform: translateX(-50%);
    z-index: 1;
  }
  .device-stage {
    position: relative;
    width: 100%;
  }
  .screen-viewport {
    position: relative;
    overflow: hidden;
    background: ${bezelUrl ? '#000' : 'transparent'};
  }
  .css-frame {
    position: relative;
    background: #141416;
    box-shadow: 0 36px 90px rgba(15, 23, 42, 0.28), inset 0 0 0 4px rgba(255, 255, 255, 0.16);
  }
  .screen-content {
    position: relative;
    transform-origin: top left;
  }
  .screen-img {
    display: block;
    user-select: none;
    -webkit-user-drag: none;
  }
  .bezel-overlay {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    pointer-events: none;
    z-index: 3;
  }
  .mask-layer, .overlay-layer {
    position: absolute;
    inset: 0;
    pointer-events: none;
  }
  .mask-layer { z-index: 1; }
  .overlay-layer { z-index: 2; }
  .missing {
    display: grid;
    place-items: center;
    background: repeating-linear-gradient(45deg, #f3f4f6, #f3f4f6 20px, #e5e7eb 20px, #e5e7eb 40px);
    color: #374151;
    font-size: 36px;
    font-weight: 600;
    text-align: center;
    padding: 40px;
    min-height: 600px;
  }
</style>
</head>
<body>
<div class="canvas" id="canvas">
  ${
    title || subtitle
      ? `<header class="header">
    ${title ? `<h1 class="title">${escapeHtml(title)}</h1>` : ''}
    ${subtitle ? `<p class="subtitle">${escapeHtml(subtitle)}</p>` : ''}
  </header>`
      : ''
  }
  <div class="device-wrap" id="device-wrap">
    <div class="device-stage" id="device-stage">
      <div class="screen-viewport" id="screen-viewport">
        <div class="screen-content" id="screen-content"></div>
      </div>
      ${bezelUrl ? `<img class="bezel-overlay" id="bezel-overlay" src="${bezelUrl}" alt="">` : ''}
    </div>
  </div>
</div>
<script>
(() => {
  const spec = ${JSON.stringify(payload)};
  const stage = document.getElementById('device-stage');
  const viewport = document.getElementById('screen-viewport');
  const content = document.getElementById('screen-content');
  const bezel = document.getElementById('bezel-overlay');

  function toPx(val, total) {
    if (typeof val == 'string' && val.endsWith('%')) return (parseFloat(val) / 100) * total;
    return Number(val) || 0;
  }

  function renderLayers(rawW, rawH) {
    const maskLayer = document.createElement('div');
    maskLayer.className = 'mask-layer';
    for (const m of spec.masks) {
      const el = document.createElement('div');
      const x = toPx(m.x, rawW);
      const y = toPx(m.y, rawH);
      const w = toPx(m.width, rawW);
      const h = toPx(m.height, rawH);
      el.style.position = 'absolute';
      el.style.left = x + 'px';
      el.style.top = y + 'px';
      el.style.width = w + 'px';
      el.style.height = h + 'px';
      if (m.radius) el.style.borderRadius = m.radius + 'px';
      if (m.type == 'blur') {
        const radius = m.blur ?? 14;
        el.style.backdropFilter = 'blur(' + radius + 'px)';
        el.style.webkitBackdropFilter = 'blur(' + radius + 'px)';
        if (m.tint) el.style.background = m.tint;
      } else if (m.type == 'replace') {
        el.style.background = m.color ?? '#ffffff';
        el.style.display = 'flex';
        el.style.alignItems = 'center';
        el.style.justifyContent = m.align ?? 'center';
        el.style.padding = '0 ' + (m.paddingX ?? 12) + 'px';
        el.style.color = m.textColor ?? '#111827';
        el.style.fontSize = (m.fontSize ?? Math.round(h * 0.52)) + 'px';
        el.style.fontWeight = String(m.fontWeight ?? 500);
        el.textContent = m.text ?? '';
      } else {
        el.style.background = m.color ?? '#ffffff';
      }
      maskLayer.appendChild(el);
    }

    const overlayLayer = document.createElement('div');
    overlayLayer.className = 'overlay-layer';
    for (const o of spec.overlays) {
      const x = toPx(o.x, rawW);
      const y = toPx(o.y, rawH);
      const w = toPx(o.width, rawW);
      const h = toPx(o.height, rawH);
      if (o.type == 'x') {
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox', '0 0 ' + w + ' ' + h);
        svg.style.position = 'absolute';
        svg.style.left = x + 'px';
        svg.style.top = y + 'px';
        svg.style.width = w + 'px';
        svg.style.height = h + 'px';
        svg.style.overflow = 'visible';
        const sw = o.strokeWidth ?? Math.max(12, Math.round(Math.min(w, h) * 0.045));
        const color = o.color ?? '#e50000';
        for (const [x1, y1, x2, y2] of [[0, 0, w, h], [w, 0, 0, h]]) {
          const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
          line.setAttribute('x1', x1);
          line.setAttribute('y1', y1);
          line.setAttribute('x2', x2);
          line.setAttribute('y2', y2);
          line.setAttribute('stroke', color);
          line.setAttribute('stroke-width', sw);
          line.setAttribute('stroke-linecap', o.lineCap ?? 'round');
          svg.appendChild(line);
        }
        overlayLayer.appendChild(svg);
      } else if (o.type == 'highlight') {
        const box = document.createElement('div');
        box.style.position = 'absolute';
        box.style.left = x + 'px';
        box.style.top = y + 'px';
        box.style.width = w + 'px';
        box.style.height = h + 'px';
        box.style.border = (o.strokeWidth ?? 8) + 'px solid ' + (o.color ?? '#ef4444');
        if (o.radius) box.style.borderRadius = o.radius + 'px';
        if (o.shadow) box.style.boxShadow = o.shadow;
        overlayLayer.appendChild(box);
      } else if (o.type == 'svg' && o.markup) {
        const wrap = document.createElement('div');
        wrap.style.position = 'absolute';
        wrap.style.left = x + 'px';
        wrap.style.top = y + 'px';
        wrap.style.width = w + 'px';
        wrap.style.height = h + 'px';
        wrap.innerHTML = o.markup;
        overlayLayer.appendChild(wrap);
      }
    }
    content.appendChild(maskLayer);
    content.appendChild(overlayLayer);
  }

  async function init() {
    if (!spec.imageUrl || !spec.imageExists) {
      content.innerHTML = '<div class="missing">Missing screenshot:<br>' + (spec.imageUrl || '(none)') + '</div>';
      viewport.style.borderRadius = (spec.device.radius ?? 24) + 'px';
      window.__PROMO_META__ = { rawWidth: 0, rawHeight: 0 };
      window.__PROMO_READY__ = true;
      return;
    }

    const img = new Image();
    img.className = 'screen-img';
    img.src = spec.imageUrl;
    await img.decode();
    if (bezel) await bezel.decode();

    const rawW = img.naturalWidth;
    const rawH = img.naturalHeight;
    const crop = spec.crop || {};
    const cTop = toPx(crop.top, rawH);
    const cRight = toPx(crop.right, rawW);
    const cBottom = toPx(crop.bottom, rawH);
    const cLeft = toPx(crop.left, rawW);
    const croppedW = Math.max(1, rawW - cLeft - cRight);
    const croppedH = Math.max(1, rawH - cTop - cBottom);

    content.style.width = rawW + 'px';
    content.style.height = rawH + 'px';
    content.appendChild(img);
    renderLayers(rawW, rawH);

    const dev = spec.device;
    let vpW, vpH, scale;
    if (bezel && dev.screen) {
      const bezelW = (dev.bezelSize && dev.bezelSize[0]) || bezel.naturalWidth;
      const bezelH = (dev.bezelSize && dev.bezelSize[1]) || bezel.naturalHeight;
      const bezelScale = dev.width / bezelW;
      stage.style.width = dev.width + 'px';
      stage.style.height = Math.round(bezelH * bezelScale) + 'px';
      vpW = dev.screen.width * bezelScale;
      vpH = dev.screen.height * bezelScale;
      viewport.style.position = 'absolute';
      viewport.style.left = (dev.screen.x * bezelScale) + 'px';
      viewport.style.top = (dev.screen.y * bezelScale) + 'px';
      viewport.style.width = vpW + 'px';
      viewport.style.height = vpH + 'px';
      if (dev.screen.radius) viewport.style.borderRadius = (dev.screen.radius * bezelScale) + 'px';
      if (dev.shadow) stage.style.filter = 'drop-shadow(' + dev.shadow + ')';
      scale = Math.max(vpW / croppedW, vpH / croppedH);
    } else if (dev.frame) {
      const preset = dev.frame == 'iphone'
        ? { padding: 28, outerRadius: 180, screenRadius: 152, color: '#141416', rim: 'rgba(255, 255, 255, 0.22)' }
        : dev.frame == 'ipad'
          ? { padding: 48, outerRadius: 72, screenRadius: 34, color: '#141416', rim: 'rgba(255, 255, 255, 0.18)' }
          : { padding: 28, outerRadius: 64, screenRadius: 36, color: '#141416', rim: 'rgba(255, 255, 255, 0.18)' };
      const frame = typeof dev.frame == 'object' ? { ...preset, ...dev.frame } : preset;
      const pad = frame.padding;
      vpW = dev.width - pad * 2;
      vpH = dev.height ? dev.height - pad * 2 : Math.round((croppedH / croppedW) * vpW);
      stage.classList.add('css-frame');
      stage.style.width = dev.width + 'px';
      stage.style.height = (vpH + pad * 2) + 'px';
      stage.style.padding = pad + 'px';
      stage.style.borderRadius = frame.outerRadius + 'px';
      stage.style.background = frame.color;
      stage.style.boxShadow = (dev.shadow || '0 36px 90px rgba(15, 23, 42, 0.28)') + ', inset 0 0 0 4px ' + frame.rim + ', 0 0 0 2px rgba(0, 0, 0, 0.35)';
      viewport.style.width = vpW + 'px';
      viewport.style.height = vpH + 'px';
      viewport.style.borderRadius = frame.screenRadius + 'px';
      viewport.style.background = '#000';
      scale = dev.fit == 'contain' ? Math.min(vpW / croppedW, vpH / croppedH) : Math.max(vpW / croppedW, vpH / croppedH);
    } else {
      vpW = dev.width;
      vpH = dev.height ?? Math.round((croppedH / croppedW) * vpW);
      stage.style.width = vpW + 'px';
      stage.style.height = vpH + 'px';
      viewport.style.width = vpW + 'px';
      viewport.style.height = vpH + 'px';
      if (dev.radius) viewport.style.borderRadius = dev.radius + 'px';
      if (dev.shadow) viewport.style.boxShadow = dev.shadow;
      if (dev.border) viewport.style.border = dev.border;
      scale = dev.fit == 'contain' ? Math.min(vpW / croppedW, vpH / croppedH) : Math.max(vpW / croppedW, vpH / croppedH);
    }

    const alignY = dev.alignY ?? 'top';
    const scaledH = croppedH * scale;
    const offsetY = alignY == 'center' ? (vpH - scaledH) / 2 : alignY == 'bottom' ? vpH - scaledH : 0;
    const scaledW = croppedW * scale;
    const offsetX = (vpW - scaledW) / 2;

    content.style.transform =
      'translate(' + (offsetX - cLeft * scale) + 'px, ' + (offsetY - cTop * scale) + 'px) scale(' + scale + ')';

    const vpRect = viewport.getBoundingClientRect();
    window.__PROMO_META__ = {
      rawWidth: rawW,
      rawHeight: rawH,
      crop: { top: cTop, right: cRight, bottom: cBottom, left: cLeft },
      scale,
      screenOriginX: vpRect.left + offsetX - cLeft * scale,
      screenOriginY: vpRect.top + offsetY - cTop * scale,
      imageUrl: spec.imageUrl,
      masks: spec.masks.map((m, i) => ({
        kind: 'mask',
        label: m._label || ('mask #' + (i + 1)),
        spec: m,
        x: toPx(m.x, rawW),
        y: toPx(m.y, rawH),
        width: toPx(m.width, rawW),
        height: toPx(m.height, rawH),
      })),
      overlays: spec.overlays.map((o, i) => ({
        kind: 'overlay',
        label: o._label || ('overlay #' + (i + 1)),
        spec: o,
        x: toPx(o.x, rawW),
        y: toPx(o.y, rawH),
        width: toPx(o.width, rawW),
        height: toPx(o.height, rawH),
      })),
    };
    window.__PROMO_SET_PREVIEW__ = (item) => {
      let layer = document.getElementById('live-preview-layer');
      if (!layer) {
        layer = document.createElement('div');
        layer.id = 'live-preview-layer';
        layer.style.position = 'absolute';
        layer.style.inset = '0';
        layer.style.pointerEvents = 'none';
        layer.style.zIndex = '4';
        content.appendChild(layer);
      }
      layer.innerHTML = '';
      if (!item) return;
      const x = toPx(item.x, rawW);
      const y = toPx(item.y, rawH);
      const w = toPx(item.width, rawW);
      const h = toPx(item.height, rawH);
      if (item.type == 'x') {
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox', '0 0 ' + w + ' ' + h);
        svg.style.position = 'absolute';
        svg.style.left = x + 'px';
        svg.style.top = y + 'px';
        svg.style.width = w + 'px';
        svg.style.height = h + 'px';
        svg.style.overflow = 'visible';
        const sw = item.strokeWidth ?? Math.max(12, Math.round(Math.min(w, h) * 0.045));
        for (const [x1, y1, x2, y2] of [[0, 0, w, h], [w, 0, 0, h]]) {
          const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
          line.setAttribute('x1', x1);
          line.setAttribute('y1', y1);
          line.setAttribute('x2', x2);
          line.setAttribute('y2', y2);
          line.setAttribute('stroke', item.color ?? '#e50000');
          line.setAttribute('stroke-width', sw);
          line.setAttribute('stroke-linecap', 'round');
          svg.appendChild(line);
        }
        layer.appendChild(svg);
        return;
      }
      const el = document.createElement('div');
      el.style.position = 'absolute';
      el.style.left = x + 'px';
      el.style.top = y + 'px';
      el.style.width = w + 'px';
      el.style.height = h + 'px';
      if (item.radius) el.style.borderRadius = item.radius + 'px';
      if (item.type == 'blur') {
        const r = item.blur ?? 14;
        el.style.backdropFilter = 'blur(' + r + 'px)';
        el.style.webkitBackdropFilter = 'blur(' + r + 'px)';
      } else if (item.type == 'replace') {
        el.style.background = item.color ?? '#ffffff';
        el.style.display = 'flex';
        el.style.alignItems = 'center';
        el.style.justifyContent = 'center';
        el.style.color = item.textColor ?? '#111827';
        el.style.fontSize = Math.round(h * 0.52) + 'px';
        el.style.fontWeight = '500';
        el.textContent = item.text ?? '';
      } else if (item.type == 'highlight') {
        el.style.border = (item.strokeWidth ?? 8) + 'px solid ' + (item.color ?? '#ef4444');
      } else {
        el.style.background = item.color ?? '#ffffff';
      }
      layer.appendChild(el);
    };
    await document.fonts.ready;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    window.__PROMO_READY__ = true;
  }
  init().catch((err) => {
    console.error(err);
    window.__PROMO_ERROR__ = err.message;
    window.__PROMO_READY__ = true;
  });
})();
</script>
</body>
</html>`
}

function renderGalleryHtml(config, jobs) {
  const targets = Object.keys(config.targets)
  const locales = [...new Set(jobs.map((j) => j.locale))]
  const cards = jobs.map((job) => ({
    targetId: job.targetId,
    locale: job.locale,
    shotId: job.shotId,
    width: job.target.width,
    height: job.target.height,
    title: job.title,
    imageExists: job.imageExists,
    output: path.relative(config.root, job.output),
    renderUrl: `/render/${encodeURIComponent(job.targetId)}/${encodeURIComponent(job.locale)}/${encodeURIComponent(job.shotId)}`,
  }))

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>soext promo preview</title>
<style>
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: -apple-system, BlinkMacSystemFont, sans-serif;
    background: #111827;
    color: #f3f4f6;
  }
  .toolbar {
    position: sticky;
    top: 0;
    z-index: 10;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 12px;
    padding: 12px 20px;
    background: #1f2937;
    border-bottom: 1px solid #374151;
  }
  .toolbar h1 { font-size: 16px; margin: 0 8px 0 0; }
  .toolbar select, .toolbar button {
    background: #374151;
    color: #f9fafb;
    border: 1px solid #4b5563;
    border-radius: 6px;
    padding: 6px 10px;
    font-size: 13px;
    cursor: pointer;
  }
  .toolbar .hint { font-size: 12px; color: #9ca3af; margin-left: auto; }
  .grid {
    display: flex;
    flex-wrap: wrap;
    gap: 24px;
    padding: 24px;
    align-items: flex-start;
  }
  .card {
    background: #1f2937;
    border: 1px solid #374151;
    border-radius: 10px;
    overflow: hidden;
    cursor: pointer;
    transition: border-color 0.15s;
  }
  .card:hover { border-color: #60a5fa; }
  .card-head {
    padding: 8px 12px;
    font-size: 12px;
    display: flex;
    justify-content: space-between;
    gap: 12px;
    border-bottom: 1px solid #374151;
    color: #d1d5db;
  }
  .card-head .dims { color: #9ca3af; }
  .frame-box { position: relative; overflow: hidden; background: #000; }
  .frame-box iframe {
    border: 0;
    transform-origin: top left;
    pointer-events: none;
    display: block;
  }
  .modal {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.85);
    z-index: 100;
    display: none;
    flex-direction: column;
  }
  .modal.open { display: flex; }
  .modal-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
    padding: 10px 16px;
    background: #1f2937;
    border-bottom: 1px solid #374151;
    font-size: 13px;
  }
  .modal-bar select, .modal-bar button {
    background: #374151;
    color: #fff;
    border: 1px solid #4b5563;
    border-radius: 6px;
    padding: 5px 10px;
    font-size: 13px;
    cursor: pointer;
  }
  .modal-bar button.primary { background: #2563eb; border-color: #3b82f6; }
  .modal-stage {
    flex: 1;
    display: grid;
    place-items: center;
    overflow: auto;
    padding: 20px;
  }
  .inspect-wrap {
    position: relative;
    user-select: none;
  }
  .inspect-wrap iframe {
    border: 0;
    transform-origin: top left;
    display: block;
    pointer-events: none;
  }
  .pick-surface {
    position: absolute;
    inset: 0;
    cursor: crosshair;
  }
  .pick-box {
    position: absolute;
    border: 2px dashed #38bdf8;
    background: rgba(56, 189, 248, 0.08);
    pointer-events: none;
    display: none;
  }
  .existing-regions {
    position: absolute;
    inset: 0;
    pointer-events: none;
  }
  .existing-region {
    position: absolute;
    border: 2px dashed #f59e0b;
    background: rgba(245, 158, 11, 0.1);
    pointer-events: auto;
    cursor: pointer;
  }
  .existing-region.overlay {
    border-color: #a855f7;
    background: rgba(168, 85, 247, 0.1);
  }
  .existing-region-label {
    position: absolute;
    top: -20px;
    left: 0;
    font-size: 11px;
    font-weight: 600;
    line-height: 1;
    padding: 3px 6px;
    border-radius: 4px;
    background: #f59e0b;
    color: #111827;
    white-space: nowrap;
  }
  .existing-region.overlay .existing-region-label {
    background: #a855f7;
    color: #fff;
  }
  .modal-bar input[type="text"], .modal-bar input[type="number"] {
    background: #111827;
    color: #fff;
    border: 1px solid #4b5563;
    border-radius: 6px;
    padding: 4px 8px;
    font-size: 12px;
  }
  .modal-bar input[type="color"] {
    width: 28px;
    height: 26px;
    border: 1px solid #4b5563;
    border-radius: 4px;
    background: transparent;
    padding: 0;
    cursor: pointer;
  }
  .modal-bar label {
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }
  .snippet {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 12px;
    background: #111827;
    color: #a7f3d0;
    padding: 6px 10px;
    border-radius: 6px;
    max-width: 420px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
</style>
</head>
<body>
<div class="toolbar">
  <h1>soext promo preview</h1>
  <label>Target:
    <select id="filter-target">
      <option value="">All (${targets.length})</option>
      ${targets.map((t) => `<option value="${escapeHtml(t)}">${escapeHtml(t)}</option>`).join('')}
    </select>
  </label>
  <label>Locale:
    <select id="filter-locale">
      <option value="">All (${locales.length})</option>
      ${locales.map((l) => `<option value="${escapeHtml(l)}">${escapeHtml(l)}</option>`).join('')}
    </select>
  </label>
  <button id="reload-btn">Reload</button>
  <span class="hint">Click any shot to inspect &amp; drag-pick mask/overlay coordinates</span>
</div>
<div class="grid" id="grid"></div>

<div class="modal" id="modal">
  <div class="modal-bar">
    <strong id="modal-title"></strong>
    <label>Effect:
      <select id="pick-type">
        <option value="fill">Mask: fill (auto-color)</option>
        <option value="blur">Mask: blur</option>
        <option value="replace">Mask: replace text</option>
        <option value="x">Overlay: red X</option>
        <option value="highlight">Overlay: highlight box</option>
      </select>
    </label>
    <label id="opt-color-wrap">Color: <input type="color" id="opt-color" value="#ffffff"></label>
    <label id="opt-blur-wrap" style="display:none">Blur: <input type="number" id="opt-blur" value="14" min="1" max="60" style="width:54px">px</label>
    <label id="opt-text-wrap" style="display:none">Text: <input type="text" id="opt-text" placeholder="Replacement text" style="width:130px"></label>
    <label>Radius: <input type="number" id="opt-radius" value="8" min="0" max="200" style="width:52px"></label>
    <label><input type="checkbox" id="show-regions" checked> Show existing regions</label>
    <code class="snippet" id="snippet">Drag over the screenshot to preview &amp; pick coordinates…</code>
    <button class="primary" id="copy-btn" disabled>Copy JSON</button>
    <button id="clear-btn" disabled>Clear</button>
    <button id="modal-reload-btn">Reload</button>
    <button id="close-btn" style="margin-left:auto">Close (Esc)</button>
  </div>
  <div class="modal-stage" id="modal-stage">
    <div class="inspect-wrap" id="inspect-wrap">
      <iframe id="inspect-frame"></iframe>
      <div class="pick-surface" id="pick-surface">
        <div class="existing-regions" id="existing-regions"></div>
        <div class="pick-box" id="pick-box"></div>
      </div>
    </div>
  </div>
</div>

<script>
const cards = ${JSON.stringify(cards)};
const grid = document.getElementById('grid');
const filterTarget = document.getElementById('filter-target');
const filterLocale = document.getElementById('filter-locale');
const modal = document.getElementById('modal');
const inspectWrap = document.getElementById('inspect-wrap');
const inspectFrame = document.getElementById('inspect-frame');
const pickSurface = document.getElementById('pick-surface');
const existingRegions = document.getElementById('existing-regions');
const showRegions = document.getElementById('show-regions');
const pickBox = document.getElementById('pick-box');
const pickType = document.getElementById('pick-type');
const optColorWrap = document.getElementById('opt-color-wrap');
const optColor = document.getElementById('opt-color');
const optBlurWrap = document.getElementById('opt-blur-wrap');
const optBlur = document.getElementById('opt-blur');
const optTextWrap = document.getElementById('opt-text-wrap');
const optText = document.getElementById('opt-text');
const optRadius = document.getElementById('opt-radius');
const snippet = document.getElementById('snippet');
const copyBtn = document.getElementById('copy-btn');
const clearBtn = document.getElementById('clear-btn');
const modalTitle = document.getElementById('modal-title');

let activeCard = null;
let inspectScale = 1;
let currentRect = null;
let lastJson = '';
let rawCanvas = null;

function renderGrid() {
  grid.innerHTML = '';
  const tf = filterTarget.value;
  const lf = filterLocale.value;
  for (const c of cards) {
    if (tf && c.targetId != tf) continue;
    if (lf && c.locale != lf) continue;
    const maxW = c.width > c.height ? 440 : 250;
    const scale = maxW / c.width;
    const boxH = Math.round(c.height * scale);
    const el = document.createElement('div');
    el.className = 'card';
    el.innerHTML =
      '<div class="card-head"><span>' + c.targetId + ' / ' + c.shotId + ' (' + c.locale + ')</span>' +
      '<span class="dims">' + c.width + '×' + c.height + '</span></div>' +
      '<div class="frame-box" style="width:' + maxW + 'px;height:' + boxH + 'px">' +
      '<iframe src="' + c.renderUrl + '" style="width:' + c.width + 'px;height:' + c.height + 'px;transform:scale(' + scale + ')"></iframe></div>';
    el.addEventListener('click', () => openModal(c));
    grid.appendChild(el);
  }
}

async function sampleEdgeColor(imageUrl, x, y, w, h) {
  if (!rawCanvas || rawCanvas.dataset.src != imageUrl) {
    const img = new Image();
    img.src = imageUrl;
    await img.decode();
    rawCanvas = document.createElement('canvas');
    rawCanvas.width = img.naturalWidth;
    rawCanvas.height = img.naturalHeight;
    rawCanvas.dataset.src = imageUrl;
    rawCanvas.getContext('2d').drawImage(img, 0, 0);
  }
  const ctx = rawCanvas.getContext('2d');
  const sx = Math.max(0, Math.min(rawCanvas.width - 1, Math.round(x > 2 ? x - 2 : x + w + 2)));
  const sy = Math.max(0, Math.min(rawCanvas.height - 1, Math.round(y + h / 2)));
  const [r, g, b] = ctx.getImageData(sx, sy, 1, 1).data;
  return '#' + [r, g, b].map((n) => n.toString(16).padStart(2, '0')).join('');
}

function syncOptionVisibility() {
  const type = pickType.value;
  optColorWrap.style.display = type != 'blur' ? '' : 'none';
  optBlurWrap.style.display = type == 'blur' ? '' : 'none';
  optTextWrap.style.display = type == 'replace' ? '' : 'none';
}

function buildPickedItem(rect) {
  const type = pickType.value;
  const item = { type, x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  const radius = Number(optRadius.value) || 0;
  if (type == 'fill' || type == 'replace') {
    item.color = optColor.value;
    if (radius) item.radius = radius;
    if (type == 'replace') item.text = optText.value;
  } else if (type == 'blur') {
    item.blur = Number(optBlur.value) || 14;
    if (radius) item.radius = radius;
  } else if (type == 'x') {
    item.color = optColor.value;
  } else if (type == 'highlight') {
    item.color = optColor.value;
    if (radius) item.radius = radius;
  }
  return item;
}

function applyLivePreview() {
  const setPreview = inspectFrame.contentWindow?.__PROMO_SET_PREVIEW__;
  if (!currentRect) {
    setPreview?.(null);
    lastJson = '';
    snippet.textContent = 'Drag over the screenshot to preview & pick coordinates…';
    copyBtn.disabled = true;
    clearBtn.disabled = true;
    return;
  }
  const item = buildPickedItem(currentRect);
  setPreview?.(item);
  lastJson = JSON.stringify(item);
  snippet.textContent = lastJson;
  copyBtn.disabled = false;
  clearBtn.disabled = false;
}

function renderExistingRegions() {
  existingRegions.innerHTML = '';
  if (!showRegions.checked) return;
  const meta = inspectFrame.contentWindow?.__PROMO_META__;
  if (!meta || !meta.scale) return;
  for (const region of [...(meta.masks || []), ...(meta.overlays || [])]) {
    const el = document.createElement('div');
    el.className = 'existing-region' + (region.kind == 'overlay' ? ' overlay' : '');
    const left = (meta.screenOriginX + region.x * meta.scale) * inspectScale;
    const top = (meta.screenOriginY + region.y * meta.scale) * inspectScale;
    const width = region.width * meta.scale * inspectScale;
    const height = region.height * meta.scale * inspectScale;
    el.style.left = left + 'px';
    el.style.top = top + 'px';
    el.style.width = width + 'px';
    el.style.height = height + 'px';
    const label = document.createElement('span');
    label.className = 'existing-region-label';
    label.textContent = region.label;
    el.appendChild(label);
    el.addEventListener('pointerdown', (e) => e.stopPropagation());
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      const { _label, ...clean } = region.spec;
      lastJson = JSON.stringify(clean);
      snippet.textContent = region.label + ': ' + lastJson;
      copyBtn.disabled = false;
    });
    existingRegions.appendChild(el);
  }
}

function openModal(card) {
  activeCard = card;
  currentRect = null;
  modalTitle.textContent = card.targetId + ' / ' + card.shotId + ' (' + card.locale + ') — ' + card.output;
  const maxW = window.innerWidth - 80;
  const maxH = window.innerHeight - 130;
  inspectScale = Math.min(maxW / card.width, maxH / card.height, 1);
  inspectWrap.style.width = Math.round(card.width * inspectScale) + 'px';
  inspectWrap.style.height = Math.round(card.height * inspectScale) + 'px';
  inspectFrame.style.width = card.width + 'px';
  inspectFrame.style.height = card.height + 'px';
  inspectFrame.style.transform = 'scale(' + inspectScale + ')';
  inspectFrame.src = card.renderUrl;
  existingRegions.innerHTML = '';
  pickBox.style.display = 'none';
  snippet.textContent = 'Drag over the screenshot to preview & pick coordinates…';
  copyBtn.disabled = true;
  clearBtn.disabled = true;
  lastJson = '';
  modal.classList.add('open');
  const waitReady = setInterval(() => {
    if (!activeCard) { clearInterval(waitReady); return; }
    if (inspectFrame.contentWindow?.__PROMO_READY__) {
      clearInterval(waitReady);
      renderExistingRegions();
    }
  }, 40);
}

function closeModal() {
  modal.classList.remove('open');
  inspectFrame.src = 'about:blank';
  activeCard = null;
  currentRect = null;
}

let dragStart = null;
pickSurface.addEventListener('pointerdown', (e) => {
  const rect = pickSurface.getBoundingClientRect();
  dragStart = { x: e.clientX - rect.left, y: e.clientY - rect.top };
  pickBox.style.display = 'block';
  pickBox.style.left = dragStart.x + 'px';
  pickBox.style.top = dragStart.y + 'px';
  pickBox.style.width = '0px';
  pickBox.style.height = '0px';
  pickSurface.setPointerCapture(e.pointerId);
});

pickSurface.addEventListener('pointermove', (e) => {
  if (!dragStart) return;
  const rect = pickSurface.getBoundingClientRect();
  const cx = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
  const cy = Math.max(0, Math.min(rect.height, e.clientY - rect.top));
  pickBox.style.left = Math.min(dragStart.x, cx) + 'px';
  pickBox.style.top = Math.min(dragStart.y, cy) + 'px';
  pickBox.style.width = Math.abs(cx - dragStart.x) + 'px';
  pickBox.style.height = Math.abs(cy - dragStart.y) + 'px';
});

pickSurface.addEventListener('pointerup', async (e) => {
  if (!dragStart) return;
  const rect = pickSurface.getBoundingClientRect();
  const cx = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
  const cy = Math.max(0, Math.min(rect.height, e.clientY - rect.top));
  const left = Math.min(dragStart.x, cx) / inspectScale;
  const top = Math.min(dragStart.y, cy) / inspectScale;
  const width = Math.abs(cx - dragStart.x) / inspectScale;
  const height = Math.abs(cy - dragStart.y) / inspectScale;
  dragStart = null;
  const meta = inspectFrame.contentWindow?.__PROMO_META__;
  if (!meta || !meta.scale || width < 4 || height < 4) return;
  const rawX = Math.max(0, Math.round((left - meta.screenOriginX) / meta.scale));
  const rawY = Math.max(0, Math.round((top - meta.screenOriginY) / meta.scale));
  const rawW = Math.max(1, Math.round(width / meta.scale));
  const rawH = Math.max(1, Math.round(height / meta.scale));
  currentRect = { x: rawX, y: rawY, width: rawW, height: rawH };
  if (pickType.value == 'fill' || pickType.value == 'replace') {
    try {
      optColor.value = await sampleEdgeColor(meta.imageUrl, rawX, rawY, rawW, rawH);
    } catch {
      optColor.value = '#ffffff';
    }
  } else if (pickType.value == 'x' || pickType.value == 'highlight') {
    optColor.value = '#e50000';
  }
  applyLivePreview();
});

pickType.addEventListener('change', () => {
  syncOptionVisibility();
  if (pickType.value == 'x' || pickType.value == 'highlight') optColor.value = '#e50000';
  if (currentRect) applyLivePreview();
});
for (const input of [optColor, optBlur, optText, optRadius]) {
  input.addEventListener('input', () => { if (currentRect) applyLivePreview(); });
}
showRegions.addEventListener('change', renderExistingRegions);
clearBtn.addEventListener('click', () => {
  currentRect = null;
  pickBox.style.display = 'none';
  applyLivePreview();
});
syncOptionVisibility();

copyBtn.addEventListener('click', async () => {
  if (!lastJson) return;
  await navigator.clipboard.writeText(lastJson);
  copyBtn.textContent = 'Copied!';
  setTimeout(() => (copyBtn.textContent = 'Copy JSON'), 1200);
});

document.getElementById('modal-reload-btn').addEventListener('click', () => {
  if (activeCard) openModal(activeCard);
});
document.getElementById('close-btn').addEventListener('click', closeModal);
document.getElementById('reload-btn').addEventListener('click', () => location.reload());
filterTarget.addEventListener('change', renderGrid);
filterLocale.addEventListener('change', renderGrid);
window.addEventListener('keydown', (e) => { if (e.key == 'Escape') closeModal(); });
renderGrid();
</script>
</body>
</html>`
}

/**
 * Starts an HTTP server serving the promo screenshot gallery and per-shot render routes.
 * @param {{root?: string, configPath?: string}} [options]
 */
export function createPromoPreviewServer({ root = process.cwd(), configPath = 'promo.json' } = {}) {
  const initial = loadPromoConfig({ root, configPath })
  return createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('X-Content-Type-Options', 'nosniff')
    try {
      if (!['GET', 'HEAD'].includes(request.method)) {
        response.writeHead(405, { Allow: 'GET, HEAD' }).end()
        return
      }
      const url = new URL(request.url, 'http://promo-preview')
      const pathname = decodeURIComponent(url.pathname)
      const config = loadPromoConfig({ root, configPath })

      if (pathname == '/' || pathname == '/index.html') {
        const html = renderGalleryHtml(config, listPromoJobs(config))
        response.writeHead(200, { 'Content-Type': MIME_TYPES['.html'] })
        response.end(request.method == 'HEAD' ? undefined : html)
        return
      }

      if (pathname.startsWith('/render/')) {
        const [, , targetId, locale, shotId] = pathname.split('/')
        const jobs = listPromoJobs(config, { target: targetId, locale, shot: shotId })
        if (jobs.length != 1) {
          response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found')
          return
        }
        const html = renderShotMarkup(jobs[0])
        response.writeHead(200, { 'Content-Type': MIME_TYPES['.html'] })
        response.end(request.method == 'HEAD' ? undefined : html)
        return
      }

      if (pathname.startsWith('/asset/')) {
        const rel = pathname.slice('/asset/'.length)
        const realRoot = await realpath(initial.root)
        const resolved = await realpath(path.join(realRoot, rel))
        const check = path.relative(realRoot, resolved)
        if (check == '..' || check.startsWith(`..${path.sep}`) || path.isAbsolute(check)) {
          response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found')
          return
        }
        const content = await readFile(resolved)
        const type = MIME_TYPES[path.extname(resolved).toLowerCase()] ?? 'application/octet-stream'
        response.writeHead(200, { 'Content-Type': type })
        response.end(request.method == 'HEAD' ? undefined : content)
        return
      }

      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found')
    } catch (error) {
      const status = ['ENOENT', 'EISDIR'].includes(error.code) ? 404 : 500
      if (status == 500) console.error('[promo preview]', error)
      response.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' })
      response.end(status == 404 ? 'Not found' : error.message)
    }
  })
}

export function startPromoPreview({
  root = process.cwd(),
  configPath = 'promo.json',
  host = '127.0.0.1',
  port = 5012,
} = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid port')
  const server = createPromoPreviewServer({ root, configPath })
  server.on('error', (error) => {
    console.error(`[promo preview] ${error.message}`)
    process.exitCode = 1
  })
  server.listen(port, host, () => {
    const address = /** @type {import('node:net').AddressInfo} */ (server.address())
    const hostname = host.includes(':') ? `[${host}]` : host
    console.log(`Promo preview: http://${hostname}:${address.port}/`)
  })
  return server
}

// Pure-Node PNG RGBA (color type 6) -> RGB (color type 2) alpha stripper for App Store Connect.
const CRC_TABLE = new Uint32Array(256)
for (let n = 0; n < 256; n++) {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  CRC_TABLE[n] = c >>> 0
}

function crc32(buffer) {
  let c = 0xffffffff
  for (let i = 0; i < buffer.length; i++) c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const out = Buffer.alloc(12 + data.length)
  out.writeUInt32BE(data.length, 0)
  out.write(type, 4, 4, 'ascii')
  data.copy(out, 8)
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length)
  return out
}

function paeth(a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c
}

/**
 * Strips the alpha channel from an 8-bit non-interlaced RGBA PNG, producing an opaque RGB PNG.
 * Returns the original buffer unchanged if it is already RGB.
 * @param {Buffer} buffer
 */
export function stripPngAlpha(buffer) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  if (buffer.length < 33 || !buffer.subarray(0, 8).equals(sig)) {
    throw new Error('Expected a valid PNG buffer')
  }
  let offset = 8
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  let interlace = 0
  const idatChunks = []
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset)
    const type = buffer.toString('ascii', offset + 4, offset + 8)
    const data = buffer.subarray(offset + 8, offset + 8 + length)
    if (type == 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
      interlace = data[12]
    } else if (type == 'IDAT') {
      idatChunks.push(data)
    } else if (type == 'IEND') {
      break
    }
    offset += 12 + length
  }
  if (colorType == 2) return buffer
  if (colorType != 6 || bitDepth != 8 || interlace != 0) {
    throw new Error(
      `Unsupported PNG format for alpha strip (colorType=${colorType}, depth=${bitDepth})`,
    )
  }
  const inflated = zlib.inflateSync(Buffer.concat(idatChunks))
  const inStride = width * 4
  const outStride = width * 3
  const prev = Buffer.alloc(inStride)
  const curr = Buffer.alloc(inStride)
  const rgbRows = Buffer.alloc(height * (outStride + 1))

  for (let y = 0; y < height; y++) {
    const rowOffset = y * (inStride + 1)
    const filter = inflated[rowOffset]
    for (let x = 0; x < inStride; x++) {
      const raw = inflated[rowOffset + 1 + x]
      const a = x >= 4 ? curr[x - 4] : 0
      const b = prev[x]
      const c = x >= 4 ? prev[x - 4] : 0
      if (filter == 0) curr[x] = raw
      else if (filter == 1) curr[x] = (raw + a) & 0xff
      else if (filter == 2) curr[x] = (raw + b) & 0xff
      else if (filter == 3) curr[x] = (raw + ((a + b) >> 1)) & 0xff
      else if (filter == 4) curr[x] = (raw + paeth(a, b, c)) & 0xff
      else throw new Error(`Unknown PNG filter type: ${filter}`)
    }
    const outRow = y * (outStride + 1)
    rgbRows[outRow] = 0
    for (let px = 0; px < width; px++) {
      const s = px * 4
      const d = outRow + 1 + px * 3
      const alpha = curr[s + 3]
      if (alpha == 255) {
        rgbRows[d] = curr[s]
        rgbRows[d + 1] = curr[s + 1]
        rgbRows[d + 2] = curr[s + 2]
      } else {
        // Composite semi-transparent edge pixels over white
        const inv = 255 - alpha
        rgbRows[d] = Math.round((curr[s] * alpha + 255 * inv) / 255)
        rgbRows[d + 1] = Math.round((curr[s + 1] * alpha + 255 * inv) / 255)
        rgbRows[d + 2] = Math.round((curr[s + 2] * alpha + 255 * inv) / 255)
      }
    }
    curr.copy(prev)
  }

  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2 // RGB, no alpha
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0
  const compressed = zlib.deflateSync(rgbRows, { level: 6 })
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

export function findChromeExecutable() {
  for (const candidate of CHROME_CANDIDATES) {
    if (fs.existsSync(candidate)) return candidate
  }
  throw new Error(
    'Could not find Chrome/Chromium for promo screenshot rendering. Set CHROME_PATH or install Google Chrome.',
  )
}

async function openCdpSession(chromePath) {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soext-promo-chrome-'))
  const proc = childProcess.spawn(
    chromePath,
    [
      '--headless=new',
      '--remote-debugging-pipe',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--hide-scrollbars',
      `--user-data-dir=${profileDir}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] },
  )

  const writer = /** @type {import('node:stream').Writable} */ (proc.stdio[3])
  const reader = /** @type {import('node:stream').Readable} */ (proc.stdio[4])
  let stderr = ''
  proc.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8')
  })

  let nextId = 1
  const pending = new Map()
  const rejectAll = (error) => {
    for (const { reject } of pending.values()) reject(error)
    pending.clear()
  }

  proc.on('error', rejectAll)
  proc.on('exit', (code, signal) => {
    rejectAll(
      new Error(
        `Headless Chrome exited (${code ?? signal ?? 'unknown'}).${stderr ? `\n${stderr}` : ''}`,
      ),
    )
  })

  let chunks = []
  reader.on('data', (chunk) => {
    let start = 0
    for (let i = 0; i < chunk.length; i++) {
      if (chunk[i] != 0) continue
      const part = chunk.subarray(start, i)
      const full = chunks.length ? Buffer.concat([...chunks, part]) : part
      chunks = []
      start = i + 1
      if (!full.length) continue
      const message = JSON.parse(full.toString('utf8'))
      if (message.id && pending.has(message.id)) {
        const { resolve, reject } = pending.get(message.id)
        pending.delete(message.id)
        if (message.error) reject(new Error(message.error.message))
        else resolve(message.result)
      }
    }
    if (start < chunk.length) chunks.push(chunk.subarray(start))
  })
  reader.on('error', rejectAll)

  const sendRaw = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const id = nextId++
      const payload = sessionId ? { id, method, params, sessionId } : { id, method, params }
      pending.set(id, { resolve, reject })
      writer.write(`${JSON.stringify(payload)}\0`)
    })

  const { targetId } = await sendRaw('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await sendRaw('Target.attachToTarget', { targetId, flatten: true })
  const send = (method, params = {}) => sendRaw(method, params, sessionId)

  await send('Page.enable')
  await send('Runtime.enable')

  return {
    send,
    async close() {
      try {
        writer.end()
      } catch {
        // ignore
      }
      proc.kill()
      await new Promise((resolve) => {
        if (proc.exitCode != null) resolve()
        else proc.once('exit', resolve)
      })
      try {
        fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
      } catch {
        // ignore lingering Chrome helper temp files
      }
    },
  }
}

/**
 * Renders configured promo screenshots using local headless Chrome via CDP.
 * @param {{root?: string, configPath?: string, target?: string, locale?: string, shot?: string, dryRun?: boolean}} [options]
 */
export async function buildPromoScreenshots({
  root = process.cwd(),
  configPath = 'promo.json',
  target,
  locale,
  shot,
  dryRun = false,
} = {}) {
  const config = loadPromoConfig({ root, configPath })
  const jobs = listPromoJobs(config, { target, locale, shot })
  if (!jobs.length) throw new Error('No matching promo shots to build')

  const missing = jobs.filter((job) => !job.imageExists)
  if (missing.length) {
    const list = missing
      .map((job) => `  ${job.targetId}/${job.locale}/${job.shotId}: ${job.image ?? '(none)'}`)
      .join('\n')
    throw new Error(`Missing raw screenshot files:\n${list}`)
  }

  if (dryRun) {
    for (const job of jobs) {
      console.log(
        `Would render ${job.targetId}/${job.locale}/${job.shotId} (${job.target.width}x${job.target.height}) -> ${path.relative(config.root, job.output)}`,
      )
    }
    return jobs.map((job) => job.output)
  }

  const chromePath = findChromeExecutable()
  const server = createPromoPreviewServer({ root, configPath })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = /** @type {import('node:net').AddressInfo} */ (server.address())
  const origin = `http://127.0.0.1:${address.port}`
  const cdp = await openCdpSession(chromePath)

  const outputs = []
  try {
    for (const job of jobs) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: job.target.width,
        height: job.target.height,
        deviceScaleFactor: 1,
        mobile: false,
      })
      const renderUrl = `${origin}/render/${encodeURIComponent(job.targetId)}/${encodeURIComponent(job.locale)}/${encodeURIComponent(job.shotId)}`
      await cdp.send('Page.navigate', { url: renderUrl })

      const deadline = Date.now() + 15000
      while (Date.now() < deadline) {
        const result = await cdp.send('Runtime.evaluate', {
          expression:
            '({ ready: Boolean(window.__PROMO_READY__), error: window.__PROMO_ERROR__ || null })',
          returnByValue: true,
        })
        const value = result?.result?.value
        if (value?.error) throw new Error(`Render error for ${job.shotId}: ${value.error}`)
        if (value?.ready) break
        await new Promise((r) => setTimeout(r, 30))
      }

      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' })
      let png = Buffer.from(data, 'base64')
      if (job.target.flatten) png = stripPngAlpha(png)
      fs.mkdirSync(path.dirname(job.output), { recursive: true })
      fs.writeFileSync(job.output, png)
      console.log(`Rendered: ${path.relative(config.root, job.output)}`)
      outputs.push(job.output)
    }
  } finally {
    await cdp.close()
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
  return outputs
}

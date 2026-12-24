import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { signHs256Jwt } from './jwt.mjs'

const AMO_API_BASE = 'https://addons.mozilla.org/api/v5'

function createAmoAuthHeader({ apiKey, apiSecret }) {
  const now = Math.floor(Date.now() / 1000)
  const token = signHs256Jwt(
    {
      iss: apiKey,
      jti: crypto.randomUUID(),
      iat: now,
      exp: now + 60,
    },
    apiSecret,
  )
  return `JWT ${token}`
}

async function readResponseBody(response) {
  const text = await response.text()
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

function formatError(prefix, status, body) {
  const detail = typeof body == 'string' ? body : JSON.stringify(body)
  return new Error(`${prefix} (HTTP ${status}): ${detail}`)
}

/**
 * Publishes an MV2 ZIP to Firefox AMO via API v5.
 */
export async function publishFirefox({
  addonId,
  zipPath,
  channel = 'listed',
  releaseNotes,
  credentials,
  draft = false,
  fetch = globalThis.fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  pollIntervalMs = 3000,
  maxPollAttempts = 60,
  log = console.log,
}) {
  const zipBytes = fs.readFileSync(zipPath)
  const form = new FormData()
  form.set('channel', channel)
  form.set('upload', new Blob([zipBytes], { type: 'application/zip' }), path.basename(zipPath))

  log(`Firefox AMO: uploading ${path.basename(zipPath)} (${channel})…`)
  const uploadResponse = await fetch(`${AMO_API_BASE}/addons/upload/`, {
    method: 'POST',
    headers: { Authorization: createAmoAuthHeader(credentials) },
    body: form,
  })
  const uploadBody = await readResponseBody(uploadResponse)
  if (!uploadResponse.ok || !uploadBody?.uuid) {
    throw formatError('Firefox AMO upload failed', uploadResponse.status, uploadBody)
  }
  const uploadUuid = uploadBody.uuid

  let validationResult = uploadBody
  for (let attempt = 0; attempt < maxPollAttempts && !validationResult.processed; attempt += 1) {
    await sleep(pollIntervalMs)
    const statusResponse = await fetch(`${AMO_API_BASE}/addons/upload/${uploadUuid}/`, {
      headers: { Authorization: createAmoAuthHeader(credentials) },
    })
    const statusBody = await readResponseBody(statusResponse)
    if (!statusResponse.ok) {
      throw formatError('Firefox AMO upload status check failed', statusResponse.status, statusBody)
    }
    validationResult = statusBody
  }
  if (!validationResult.processed) {
    throw new Error(`Firefox AMO validation timed out for upload ${uploadUuid}`)
  }
  if (!validationResult.valid) {
    const messages = (validationResult.validation?.messages ?? [])
      .map(
        (entry) =>
          `[${entry.type ?? 'error'}] ${entry.message}${entry.file ? ` (${entry.file})` : ''}`,
      )
      .join('\n')
    throw new Error(
      `Firefox AMO validation failed for upload ${uploadUuid}${messages ? `:\n${messages}` : ''}`,
    )
  }

  if (draft) {
    log(`Firefox AMO: upload validated (${uploadUuid}); skipping version submission (--draft)`)
    return {
      store: 'firefox',
      status: 'draft',
      addonId,
      uploadUuid,
    }
  }

  const versionPayload = { upload: uploadUuid }
  if (releaseNotes && Object.keys(releaseNotes).length > 0) {
    versionPayload.release_notes = releaseNotes
  }
  log(`Firefox AMO: submitting version for ${addonId}…`)
  const versionResponse = await fetch(
    `${AMO_API_BASE}/addons/addon/${encodeURIComponent(addonId)}/versions/`,
    {
      method: 'POST',
      headers: {
        Authorization: createAmoAuthHeader(credentials),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(versionPayload),
    },
  )
  const versionBody = await readResponseBody(versionResponse)
  if (!versionResponse.ok) {
    throw formatError('Firefox AMO version submission failed', versionResponse.status, versionBody)
  }
  log(`Firefox AMO: submitted version ${versionBody?.version ?? versionBody?.id ?? ''}`.trim())
  return {
    store: 'firefox',
    status: 'submitted',
    addonId,
    uploadUuid,
    versionId: versionBody?.id,
  }
}

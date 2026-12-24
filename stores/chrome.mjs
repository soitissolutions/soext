import fs from 'node:fs'
import path from 'node:path'

import { signRs256Jwt } from './jwt.mjs'

const CWS_API_BASE = 'https://chromewebstore.googleapis.com'
const CWS_SCOPE = 'https://www.googleapis.com/auth/chromewebstore'
const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token'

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

export async function fetchGoogleAccessToken(serviceAccount, { fetch = globalThis.fetch } = {}) {
  const tokenUri = serviceAccount.token_uri || DEFAULT_TOKEN_URI
  const now = Math.floor(Date.now() / 1000)
  const assertion = signRs256Jwt(
    {
      iss: serviceAccount.client_email,
      scope: CWS_SCOPE,
      aud: tokenUri,
      iat: now,
      exp: now + 3600,
    },
    serviceAccount.private_key,
  )
  const response = await fetch(tokenUri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }).toString(),
  })
  const body = await readResponseBody(response)
  if (!response.ok || !body?.access_token) {
    throw formatError('Google OAuth token exchange failed', response.status, body)
  }
  return body.access_token
}

/**
 * Publishes an MV3 ZIP to Chrome Web Store via API v2.
 */
export async function publishChrome({
  publisherId,
  extensionId,
  zipPath,
  publishType = 'DEFAULT_PUBLISH',
  credentials,
  draft = false,
  fetch = globalThis.fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  pollIntervalMs = 3000,
  maxPollAttempts = 60,
  log = console.log,
}) {
  const accessToken = await fetchGoogleAccessToken(credentials.serviceAccount, { fetch })
  const itemPath = `publishers/${encodeURIComponent(publisherId)}/items/${encodeURIComponent(extensionId)}`
  const authHeaders = { Authorization: `Bearer ${accessToken}` }

  log(`Chrome Web Store: uploading ${path.basename(zipPath)}…`)
  const uploadResponse = await fetch(`${CWS_API_BASE}/upload/v2/${itemPath}:upload`, {
    method: 'POST',
    headers: {
      ...authHeaders,
      'Content-Type': 'application/zip',
    },
    body: fs.readFileSync(zipPath),
  })
  const uploadBody = await readResponseBody(uploadResponse)
  if (!uploadResponse.ok) {
    throw formatError('Chrome Web Store upload failed', uploadResponse.status, uploadBody)
  }

  let uploadState = uploadBody?.uploadState
  if (uploadState == 'IN_PROGRESS') {
    for (let attempt = 0; attempt < maxPollAttempts && uploadState == 'IN_PROGRESS'; attempt += 1) {
      await sleep(pollIntervalMs)
      const statusResponse = await fetch(`${CWS_API_BASE}/v2/${itemPath}:fetchStatus`, {
        headers: authHeaders,
      })
      const statusBody = await readResponseBody(statusResponse)
      if (!statusResponse.ok) {
        throw formatError('Chrome Web Store fetchStatus failed', statusResponse.status, statusBody)
      }
      uploadState = statusBody?.lastAsyncUploadState
    }
  }
  if (uploadState != 'SUCCEEDED') {
    throw new Error(
      `Chrome Web Store upload did not succeed (state: ${uploadState ?? 'unknown'}): ${JSON.stringify(uploadBody)}`,
    )
  }

  if (draft) {
    log(`Chrome Web Store: uploaded draft for ${extensionId}; skipping publish (--draft)`)
    return {
      store: 'chrome',
      status: 'draft',
      itemId: extensionId,
      crxVersion: uploadBody?.crxVersion,
    }
  }

  log(`Chrome Web Store: publishing ${extensionId} (${publishType})…`)
  const publishResponse = await fetch(`${CWS_API_BASE}/v2/${itemPath}:publish`, {
    method: 'POST',
    headers: {
      ...authHeaders,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ publishType }),
  })
  const publishBody = await readResponseBody(publishResponse)
  if (!publishResponse.ok) {
    throw formatError('Chrome Web Store publish failed', publishResponse.status, publishBody)
  }
  log(`Chrome Web Store: submitted (${publishBody?.state ?? 'ok'})`)
  return {
    store: 'chrome',
    status: 'submitted',
    itemId: extensionId,
    crxVersion: uploadBody?.crxVersion,
    state: publishBody?.state,
  }
}

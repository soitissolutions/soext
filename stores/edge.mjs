import fs from 'node:fs'
import path from 'node:path'

const EDGE_API_BASE = 'https://api.addons.microsoftedge.microsoft.com/v1'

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

function extractOperationId(location) {
  if (!location) return null
  const trimmed = location.trim().replace(/\/+$/, '')
  const segment = trimmed.split('/').pop()
  return segment || null
}

async function pollEdgeOperation(
  url,
  headers,
  label,
  { fetch, sleep, pollIntervalMs, maxPollAttempts },
) {
  let result
  for (let attempt = 0; attempt < maxPollAttempts; attempt += 1) {
    if (attempt > 0) await sleep(pollIntervalMs)
    const response = await fetch(url, { headers })
    const body = await readResponseBody(response)
    if (!response.ok) {
      throw formatError(`Microsoft Edge ${label} status check failed`, response.status, body)
    }
    result = body
    if (result?.status && result.status != 'InProgress') break
  }
  if (!result || result.status == 'InProgress') {
    throw new Error(`Microsoft Edge ${label} timed out`)
  }
  if (result.status != 'Succeeded') {
    const details = [result.errorCode, result.message, ...(result.errors ?? [])]
      .filter(Boolean)
      .join(' — ')
    throw new Error(`Microsoft Edge ${label} failed (${result.status}): ${details}`)
  }
  return result
}

/**
 * Publishes an MV3 ZIP to Microsoft Edge Add-ons via API v1.1.
 */
export async function publishEdge({
  productId,
  zipPath,
  notes = '',
  credentials,
  draft = false,
  fetch = globalThis.fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  pollIntervalMs = 3000,
  maxPollAttempts = 60,
  log = console.log,
}) {
  const productUrl = `${EDGE_API_BASE}/products/${encodeURIComponent(productId)}`
  const authHeaders = {
    Authorization: `ApiKey ${credentials.apiKey}`,
    'X-ClientID': credentials.clientId,
  }

  log(`Microsoft Edge: uploading ${path.basename(zipPath)}…`)
  const uploadResponse = await fetch(`${productUrl}/submissions/draft/package`, {
    method: 'POST',
    headers: {
      ...authHeaders,
      'Content-Type': 'application/zip',
    },
    body: fs.readFileSync(zipPath),
  })
  const uploadBody = await readResponseBody(uploadResponse)
  if (!uploadResponse.ok) {
    throw formatError('Microsoft Edge package upload failed', uploadResponse.status, uploadBody)
  }
  const uploadOperationId = extractOperationId(uploadResponse.headers.get('location'))
  if (!uploadOperationId) {
    throw new Error('Microsoft Edge upload succeeded without a Location operation ID header')
  }

  await pollEdgeOperation(
    `${productUrl}/submissions/draft/package/operations/${encodeURIComponent(uploadOperationId)}`,
    authHeaders,
    'package upload',
    { fetch, sleep, pollIntervalMs, maxPollAttempts },
  )

  if (draft) {
    log(`Microsoft Edge: uploaded draft package (${uploadOperationId}); skipping submit (--draft)`)
    return {
      store: 'edge',
      status: 'draft',
      productId,
      uploadOperationId,
    }
  }

  log(`Microsoft Edge: submitting ${productId} for certification…`)
  const submitResponse = await fetch(`${productUrl}/submissions`, {
    method: 'POST',
    headers: {
      ...authHeaders,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ notes }),
  })
  const submitBody = await readResponseBody(submitResponse)
  if (!submitResponse.ok) {
    throw formatError('Microsoft Edge submission failed', submitResponse.status, submitBody)
  }
  const submissionOperationId = extractOperationId(submitResponse.headers.get('location'))
  if (!submissionOperationId) {
    throw new Error('Microsoft Edge submission succeeded without a Location operation ID header')
  }

  await pollEdgeOperation(
    `${productUrl}/submissions/operations/${encodeURIComponent(submissionOperationId)}`,
    authHeaders,
    'submission',
    { fetch, sleep, pollIntervalMs, maxPollAttempts },
  )
  log('Microsoft Edge: submitted')
  return {
    store: 'edge',
    status: 'submitted',
    productId,
    uploadOperationId,
    submissionOperationId,
  }
}

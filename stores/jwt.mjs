import crypto from 'node:crypto'

function encodeJson(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url')
}

export function signHs256Jwt(payload, secret) {
  const input = `${encodeJson({ alg: 'HS256', typ: 'JWT' })}.${encodeJson(payload)}`
  const signature = crypto.createHmac('sha256', secret).update(input).digest('base64url')
  return `${input}.${signature}`
}

export function signRs256Jwt(payload, privateKeyPem) {
  const input = `${encodeJson({ alg: 'RS256', typ: 'JWT' })}.${encodeJson(payload)}`
  const signature = crypto
    .sign('RSA-SHA256', Buffer.from(input), privateKeyPem)
    .toString('base64url')
  return `${input}.${signature}`
}

export function signEs256Jwt(payload, privateKeyPem, keyId) {
  const input = `${encodeJson({ alg: 'ES256', kid: keyId, typ: 'JWT' })}.${encodeJson(payload)}`
  const signature = crypto
    .sign('sha256', Buffer.from(input), { key: privateKeyPem, dsaEncoding: 'ieee-p1363' })
    .toString('base64url')
  return `${input}.${signature}`
}

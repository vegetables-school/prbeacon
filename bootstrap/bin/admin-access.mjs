import { createPublicKey, verify } from 'node:crypto'
import { isIP } from 'node:net'

import { hostname } from './config.mjs'

const jwtFormat = /^([\w-]+)\.([\w-]+)\.([\w-]+)$/
const audienceFormat = /^[a-f0-9]{64}$/
const teamFormat = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/
const emailFormat = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/
const refreshInterval = 15 * 60 * 1000
const retryInterval = 30 * 1000

export function readAdminAccess(env = process.env) {
  const host = env.PRBEACON_ADMIN_HOST
  const team = env.PRBEACON_ACCESS_TEAM
  const audience = env.PRBEACON_ACCESS_AUD
  const email = env.PRBEACON_ACCESS_EMAIL?.trim().toLowerCase()
  if (![host, team, audience, email].some(Boolean)) return undefined
  if (!host || isIP(host) || !teamFormat.test(team ?? '') ||
      !audienceFormat.test(audience ?? '') || !emailFormat.test(email ?? '')) {
    throw new Error('配置线上后台时必须设置管理域名、Cloudflare Access 团队域名、应用 AUD 和管理员邮箱。')
  }
  return { host: hostname(host), issuer: `https://${team}`, audience, email }
}

const parsePart = (value) => JSON.parse(Buffer.from(value, 'base64url').toString('utf8'))

export function accessIdentityVerifier({ issuer, audience, email }, fetchKeys = fetch) {
  const url = new URL('/cdn-cgi/access/certs', issuer)
  let keys = new Map()
  let expiresAt = 0
  let retryAt = 0
  let fetching

  async function refresh() {
    const response = await fetchKeys(url, { redirect: 'error', signal: AbortSignal.timeout(5000) })
    if (!response.ok) throw new Error('Cloudflare Access signing keys unavailable')
    const jwks = await response.json()
    const next = new Map()
    for (const jwk of jwks.keys) {
      if (jwk.kty !== 'RSA' || (jwk.alg && jwk.alg !== 'RS256') || (jwk.use && jwk.use !== 'sig') ||
          typeof jwk.kid !== 'string') continue
      next.set(jwk.kid, createPublicKey({ key: jwk, format: 'jwk' }))
    }
    if (!next.size) throw new Error('Cloudflare Access did not return a signing key')
    keys = next
    expiresAt = Date.now() + refreshInterval
  }

  return async (token) => {
    if (typeof token !== 'string' || token.length > 8192) return undefined
    const parts = jwtFormat.exec(token)
    if (!parts) return undefined
    try {
      const [, encodedHeader, encodedClaims, signature] = parts
      const header = parsePart(encodedHeader)
      if (header.alg !== 'RS256' || header.crit !== undefined ||
          typeof header.kid !== 'string' || header.kid.length > 128) return undefined
      const claims = parsePart(encodedClaims)
      const now = Math.floor(Date.now() / 1000)
      if (claims.iss !== issuer || !Array.isArray(claims.aud) || !claims.aud.includes(audience) ||
          claims.type !== 'app' || typeof claims.sub !== 'string' || !claims.sub || claims.sub.length > 128 ||
          typeof claims.email !== 'string' || claims.email.toLowerCase() !== email ||
          !Number.isSafeInteger(claims.exp) || claims.exp <= now ||
          (claims.nbf !== undefined && (!Number.isSafeInteger(claims.nbf) || claims.nbf > now))) return undefined

      if (Date.now() >= expiresAt || !keys.has(header.kid)) {
        if (!fetching && Date.now() >= retryAt) {
          retryAt = Date.now() + retryInterval
          fetching = refresh().catch(() => {}).finally(() => {
            // Keep the cooldown after an unknown key or a failed fetch.
            retryAt = Date.now() + retryInterval
            fetching = undefined
          })
        }
        await fetching
      }
      const key = keys.get(header.kid)
      if (!key || Date.now() >= expiresAt ||
          !verify('RSA-SHA256', Buffer.from(`${encodedHeader}.${encodedClaims}`), key, Buffer.from(signature, 'base64url'))) {
        return undefined
      }
      return { subject: claims.sub, expires: claims.exp * 1000 }
    } catch {
      return undefined
    }
  }
}

export function accessVerifier(config, fetchKeys) {
  const verifyIdentity = accessIdentityVerifier(config, fetchKeys)
  return async (token) => (await verifyIdentity(token))?.subject
}

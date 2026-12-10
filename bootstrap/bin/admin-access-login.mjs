import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'

import { accessIdentityVerifier, readAdminAccess } from './admin-access.mjs'
import { readAdminSettings, saveAdminSettings } from './admin-setup.mjs'

const flowAge = 5 * 60 * 1000
const sessionAge = 8 * 60 * 60 * 1000
const maximumFlows = 32
const opaque = () => randomBytes(32).toString('base64url')
const opaquePattern = /^[\w-]{43}$/
const digest = (value) => createHash('sha256').update(value).digest('hex')
const matches = (expected, value) => opaquePattern.test(value ?? '') &&
  timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(digest(value), 'hex'))

export function readAccessLogin(env = process.env) {
  const access = readAdminAccess({
    PRBEACON_ADMIN_HOST: env.PRBEACON_ACCESS_LOGIN_HOST,
    PRBEACON_ACCESS_TEAM: env.PRBEACON_ACCESS_LOGIN_TEAM,
    PRBEACON_ACCESS_AUD: env.PRBEACON_ACCESS_LOGIN_AUD,
    PRBEACON_ACCESS_EMAIL: env.PRBEACON_ACCESS_LOGIN_EMAIL,
  })
  const port = Number(env.PRBEACON_ACCESS_LOGIN_PORT ?? 8942)
  if (!access || !Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error('Cloudflare 登录需要填写 PRBEACON_ACCESS_LOGIN_HOST、TEAM、AUD、EMAIL 和有效的回调端口。')
  }
  return { ...access, port }
}

export function createAccessLogin({ directory, adminPort, config, fetchAccessKeys }) {
  if (adminPort === config.port) throw new Error('Cloudflare 回调端口必须与本机管理端口不同。')
  const localOrigin = 'http://127.0.0.1:' + adminPort
  const publicOrigin = 'https://' + config.host
  const verify = accessIdentityVerifier(config, fetchAccessKeys)
  const sessionName = 'admin-ssh-access-session-' + adminPort
  const scope = digest(JSON.stringify([config.host, config.issuer, config.audience, config.email]))
  const flows = new Map()
  let current = readAdminSettings(directory, sessionName)
  if (current?.scope !== scope || !/^[0-9a-f]{64}$/.test(current?.digest ?? '') ||
      !Number.isSafeInteger(current?.expires) || typeof current?.subject !== 'string') current = undefined

  const flowCookie = 'prbeacon_access_flow_' + adminPort
  const sessionCookie = 'prbeacon_access_session_' + adminPort
  const setCookie = (name, value, age) => `${name}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}`

  function begin(browser) {
    const now = Date.now()
    for (const [state, flow] of flows) {
      if (flow.expires <= now || matches(flow.browser, browser)) flows.delete(state)
    }
    if (flows.size >= maximumFlows) return undefined
    const state = opaque()
    const bind = opaque()
    flows.set(state, { browser: digest(bind), expires: now + flowAge })
    return { url: publicOrigin + '/verify?state=' + state, cookie: setCookie(flowCookie, bind, flowAge / 1000) }
  }

  function complete(browser, value) {
    const [state, proof, extra] = (value ?? '').split('.')
    const flow = extra === undefined && opaquePattern.test(state) && flows.get(state)
    const now = Date.now()
    if (!flow?.proof || flow.expires <= now || flow.identity.expires <= now ||
        !matches(flow.browser, browser) || !matches(flow.proof, proof)) return undefined
    const session = opaque()
    const expires = Math.min(flow.identity.expires, now + sessionAge)
    const next = { scope, subject: flow.identity.subject, expires, digest: digest(session) }
    saveAdminSettings(directory, sessionName, next)
    current = next
    flows.delete(state)
    return [setCookie(flowCookie, '', 0), setCookie(sessionCookie, session, Math.ceil((expires - now) / 1000))]
  }

  function signedIn(session) {
    return Boolean(current && current.expires > Date.now() && matches(current.digest, session))
  }

  function status(session) {
    const base = { method: 'cloudflare-access' }
    return signedIn(session)
      ? { ...base, user: config.email, role: 'owner', sessionRemainingMs: current.expires - Date.now() }
      : base
  }

  function logout(browser) {
    rmSync(join(directory, '.local', sessionName + '.json'), { force: true })
    current = undefined
    for (const [state, flow] of flows) {
      if (matches(flow.browser, browser)) flows.delete(state)
    }
    return [setCookie(flowCookie, '', 0), setCookie(sessionCookie, '', 0)]
  }

  // The proxy for this listener never reaches the management router.
  const callback = createServer(async (request, response) => {
    const reply = (status, message, headers = {}) => {
      response.writeHead(status, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
        ...headers,
      })
      response.end(message)
    }
    const state = request.method === 'GET' && request.headers.host === config.host &&
      /^\/verify\?state=([\w-]{43})$/.exec(request.url ?? '')?.[1]
    if (!state) return reply(404, 'Not found')
    const flow = flows.get(state)
    if (!flow || flow.proof || flow.expires <= Date.now()) return reply(410, '登录请求已失效，请回到本机后台重新登录。')
    const identity = await verify(request.headers['cf-access-jwt-assertion'])
    if (!identity) return reply(403, 'Cloudflare Access 未授予此身份管理权限。')
    if (flows.get(state) !== flow || flow.proof || flow.expires <= Date.now() || identity.expires <= Date.now()) {
      return reply(410, '登录请求已失效，请回到本机后台重新登录。')
    }
    const proof = opaque()
    flow.proof = digest(proof)
    flow.identity = identity
    return reply(303, '', { Location: localOrigin + '/#access=' + state + '.' + proof })
  })

  return { begin, complete, signedIn, status, logout, flowCookie, sessionCookie, callback }
}

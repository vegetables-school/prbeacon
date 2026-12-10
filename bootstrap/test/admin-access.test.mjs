import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { request } from 'node:http'
import { createServer } from 'node:net'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

import { accessVerifier, readAdminAccess } from '../bin/admin-access.mjs'
import { readAccessLogin } from '../bin/admin-access-login.mjs'
import { serveAdmin } from '../bin/admin.mjs'

const access = readAdminAccess({
  PRBEACON_ADMIN_HOST: 'admin.example.test',
  PRBEACON_ACCESS_TEAM: 'example.cloudflareaccess.com',
  PRBEACON_ACCESS_AUD: '1'.repeat(64),
  PRBEACON_ACCESS_EMAIL: 'owner@example.test',
})
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key', alg: 'RS256', use: 'sig' }
const keys = async (url) => {
  assert.equal(String(url), 'https://example.cloudflareaccess.com/cdn-cgi/access/certs')
  return Response.json({ keys: [jwk] })
}
const pack = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
const token = (changes = {}, header = {}) => {
  const claims = {
    type: 'app', iss: access.issuer, aud: [access.audience], sub: 'owner-id', email: access.email,
    exp: Math.floor(Date.now() / 1000) + 300, ...changes,
  }
  const value = pack({ alg: 'RS256', kid: jwk.kid, ...header }) + '.' + pack(claims)
  return value + '.' + sign('RSA-SHA256', Buffer.from(value), privateKey).toString('base64url')
}

test('rejects partial configuration, other applications, expired and forged assertions', async () => {
  assert.equal(readAdminAccess({}), undefined)
  assert.throws(() => readAdminAccess({ PRBEACON_ADMIN_HOST: 'admin.example.test' }), /应用 AUD/)
  let fetched = 0
  const verify = accessVerifier(access, async (url) => {
    fetched++
    return keys(url)
  })
  assert.equal(await verify(token()), 'owner-id')
  const wrongClaims = [
    { email: 'another@example.test' }, { aud: ['0'.repeat(64)] }, { iss: 'https://another.cloudflareaccess.com' },
    { exp: 1 }, { nbf: Math.floor(Date.now() / 1000) + 600 }, { type: 'org' }, { sub: '' },
  ]
  for (const claims of wrongClaims) assert.equal(await verify(token(claims)), undefined)
  assert.equal(await verify(token({}, { alg: 'HS256' })), undefined)
  assert.equal(await verify(token().replace(/\.[^.]+$/, '.Zm9yZ2Vk')), undefined)
  assert.equal(await verify(token({}, { kid: 'unexpected' })), undefined)
  assert.equal(fetched, 1)
})

async function sparePort() {
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address()
  await new Promise((resolve) => probe.close(resolve))
  return port
}

test('requires Access and the allowed GitHub user, blocks sibling-origin posts and binds cookies to the Access user', async (t) => {
  const directory = await mkdtemp('/tmp/prbeacon-access-')
  const port = await sparePort()
  let githubUser = 'wrong-user'
  let tokenRequests = 0
  let failProfile = false
  let timestampOffset = 0
  const now = Date.now
  t.mock.method(Date, 'now', () => now() + timestampOffset)
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (url === 'https://github.com/login/device/code') {
      return Response.json({ device_code: 'device', user_code: 'TEST-123', interval: 1, expires_in: 60 })
    }
    if (url === 'https://github.com/login/oauth/access_token') {
      tokenRequests++
      return Response.json({ access_token: 'fixture' })
    }
    assert.equal(url, 'https://api.github.com/user')
    if (failProfile) return new Response(null, { status: 503 })
    return Response.json({ login: githubUser })
  })
  const startServer = () => serveAdmin({
    directory, port, oauth: { clientId: 'fixture', allowedUser: 'owner-github' }, access, fetchAccessKeys: keys,
  })
  let server = startServer()
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve))
    await rm(directory, { recursive: true, force: true })
  })
  await once(server, 'listening')
  const call = (path, headers, method = 'GET', body) => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, headers, method, agent: false }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { body += chunk })
      res.on('end', () => resolve({ status: res.statusCode, cookies: res.headers['set-cookie'], body }))
    })
    req.on('error', reject)
    req.end(body)
  })
  const remote = { host: access.host, origin: `https://${access.host}`, 'cf-access-jwt-assertion': token() }
  assert.equal((await call('/healthz')).status, 200)
  assert.equal((await call('/healthz', remote)).status, 404)
  assert.equal((await call('/api/config')).status, 403)
  assert.equal((await call('/api/config', { host: access.host, 'cf-access-authenticated-user-email': access.email })).status, 403)
  assert.equal((await call('/api/config', remote)).status, 401)
  assert.equal((await call('/api/previews?repository=101', remote)).status, 401)
  assert.equal((await call('/api/updates/source', remote, 'POST')).status, 401)
  assert.equal((await call('/api/save-rate-policy', remote, 'POST')).status, 401)
  assert.deepEqual(JSON.parse((await call('/api/session', remote)).body), { access: 'cloudflare', flow: null })
  assert.equal((await call('/login', { ...remote, origin: 'https://preview.example.test' }, 'POST')).status, 403)

  async function beginLogin() {
    const start = await call('/login', remote, 'POST')
    assert.equal(start.status, 200)
    assert.match(start.cookies[0], /^__Host-.*; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+; Secure$/)
    const headers = { ...remote, cookie: start.cookies[0].split(';')[0] }
    assert.equal(JSON.parse((await call('/api/session', headers)).body).flow.userCode, 'TEST-123')
    timestampOffset += 1000
    return headers
  }
  const complete = (headers) => call('/complete-login', headers, 'POST')

  const denied = await complete(await beginLogin())
  assert.equal(denied.status, 403)
  assert.equal(denied.cookies.length, 1)
  assert.match(denied.cookies[0], /Max-Age=0/)
  githubUser = 'owner-github'
  const flow = await beginLogin()
  failProfile = true
  const pending = await complete(flow)
  assert.equal(pending.status, 202)
  assert.match(JSON.parse(pending.body).message, /自动重试/)
  assert.equal(pending.cookies, undefined)
  assert.equal(JSON.parse((await call('/api/session', flow)).body).flow.userCode, 'TEST-123')
  failProfile = false
  timestampOffset += 1000
  const allowed = await complete(flow)
  assert.equal(tokenRequests, 2, 'retry should reuse the already exchanged GitHub token')
  assert.equal(allowed.status, 200)
  const session = allowed.cookies.find((cookie) => cookie.startsWith('__Host-pr_preview_admin_'))
  assert.match(session, /SameSite=Strict.*; Secure$/)
  const cookie = session.split(';')[0]
  assert.equal((await call('/api/config', { ...remote, cookie })).status, 200)
  const form = { ...remote, cookie, 'content-type': 'application/x-www-form-urlencoded' }
  assert.equal((await call('/api/updates/source', form, 'POST', 'repository=invalid')).status, 400)
  const saved = await call('/api/updates/source', form, 'POST', 'repository=example-org%2Ffork')
  assert.equal(saved.status, 200)
  assert.equal(JSON.parse(saved.body).repository, 'example-org/fork')
  assert.equal(JSON.parse((await call('/api/config', { ...remote, cookie })).body).updateSource.repository, 'example-org/fork')
  assert.equal((await call('/api/updates/source', form, 'POST', 'repository=')).status, 200)
  const readPolicy = async () => JSON.parse((await call('/api/config', { ...remote, cookie })).body)
  const before = (await readPolicy()).ratePolicy
  assert.deepEqual(before, { previewPerIpDay: 100, previewPerPrHour: 0, uploadsPerOwnerDay: 100 })
  async function configurePolicy(value) {
    const body = new URLSearchParams(value).toString()
    assert.equal((await call('/api/save-rate-policy', form, 'POST', body)).status, 202)
    const end = Date.now() + 5000
    for (;;) {
      const config = await readPolicy()
      if (!config.busy) return config
      assert.ok(Date.now() < end, 'rate policy worker did not complete')
      await delay(20)
    }
  }
  const policy = { previewPerIpDay: 3, previewPerPrHour: 4, uploadsPerOwnerDay: 5 }
  assert.deepEqual((await configurePolicy(policy)).ratePolicy, policy)
  const invalid = await configurePolicy({ ...policy, previewPerPrHour: -1 })
  assert.equal(invalid.result.failed, true)
  assert.deepEqual(invalid.ratePolicy, policy)
  async function readSession() {
    const result = await call('/api/session', { ...remote, cookie })
    assert.equal(result.status, 200)
    return JSON.parse(result.body)
  }
  const beforeRestart = await readSession()
  assert.equal(beforeRestart.user, 'owner-github')
  assert.equal(beforeRestart.access, 'cloudflare')
  assert.ok(beforeRestart.sessionRemainingMs > 0 && beforeRestart.sessionRemainingMs <= 8 * 60 * 60 * 1000)
  assert.equal((await call('/api/config', { ...remote, cookie, 'cf-access-jwt-assertion': token({ sub: 'new-subject' }) })).status, 401)
  assert.equal((await call('/api/config', { host: access.host, cookie })).status, 403)
  await new Promise((resolve) => server.close(resolve))
  server = startServer()
  await once(server, 'listening')
  const afterRestart = await readSession()
  assert.equal(afterRestart.user, 'owner-github')
  assert.ok(afterRestart.sessionRemainingMs <= beforeRestart.sessionRemainingMs)
  assert.equal(tokenRequests, 2, 'refresh and restart should not contact GitHub')

  timestampOffset += 8 * 60 * 60 * 1000
  const expired = { ...remote, cookie, 'cf-access-jwt-assertion': token() }
  assert.deepEqual(JSON.parse((await call('/api/session', expired)).body), { access: 'cloudflare', flow: null })
  assert.equal((await call('/api/config', expired)).status, 401)
  assert.equal(tokenRequests, 2, 'expiry should wait for an explicit new login')
})

test('Access MFA mode isolates the callback, hands off once to the original browser and persists only the local session', async (t) => {
  const directory = await mkdtemp('/tmp/prbeacon-ssh-access-')
  const port = await sparePort()
  let callbackPort = await sparePort()
  while (callbackPort === port) callbackPort = await sparePort()
  const env = {
    PRBEACON_ACCESS_LOGIN_HOST: 'login.example.test',
    PRBEACON_ACCESS_LOGIN_TEAM: 'example.cloudflareaccess.com',
    PRBEACON_ACCESS_LOGIN_AUD: access.audience,
    PRBEACON_ACCESS_LOGIN_EMAIL: access.email,
    PRBEACON_ACCESS_LOGIN_PORT: String(callbackPort),
  }
  assert.throws(() => readAccessLogin({}), /回调端口/)
  assert.throws(() => readAccessLogin({ ...env, PRBEACON_ACCESS_LOGIN_PORT: '443' }), /回调端口/)
  assert.throws(() => readAccessLogin({ ...env, PRBEACON_ACCESS_LOGIN_TEAM: 'example.test' }), /团队域名/)
  const accessLogin = readAccessLogin(env)
  assert.throws(() => serveAdmin({ directory, port, accessLogin, access }), /同时启用/)
  assert.throws(() => serveAdmin({ directory, port, accessLogin: { ...accessLogin, port } }), /端口必须/)
  const startServer = () => serveAdmin({ directory, port, accessLogin, fetchAccessKeys: keys,
    oauth: { allowedUser: 'old-github', clientId: 'old-client' },
    onSetupCode: () => assert.fail('Access mode must not create an Authy owner setup code'),
  })
  let server = startServer()
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve))
    await rm(directory, { recursive: true, force: true })
  })
  await once(server, 'listening')
  assert.equal(server.address().address, '127.0.0.1')
  const origin = 'http://127.0.0.1:' + port
  const publicOrigin = 'https://' + accessLogin.host
  const call = (destination, path, headers = {}, form) => new Promise((resolve, reject) => {
    const body = form === undefined ? undefined : new URLSearchParams(form).toString()
    const req = request({ host: '127.0.0.1', port: destination, path, agent: false,
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? headers : { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
    }, (res) => {
      let body = ''
      res.setEncoding('utf8').on('data', (part) => { body += part })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }))
    })
    req.on('error', reject)
    req.end(body)
  })
  const local = (path, headers, form) => call(port, path, headers, form)
  const remote = (path, jwt, headers, form) => call(callbackPort, path, {
    host: accessLogin.host, ...(jwt ? { 'cf-access-jwt-assertion': jwt } : {}), ...headers,
  }, form)
  const cookies = (res) => res.headers['set-cookie'].map((cookie) => cookie.split(';')[0])
  const start = async () => {
    const response = await local('/login', { origin }, {})
    assert.equal(response.status, 200)
    assert.match(response.headers['set-cookie'][0], /HttpOnly; SameSite=Strict/)
    const url = new URL(JSON.parse(response.body).url)
    assert.equal(url.origin, publicOrigin)
    assert.match(url.pathname + url.search, /^\/verify\?state=[\w-]{43}$/)
    return { path: url.pathname + url.search, cookie: cookies(response)[0] }
  }
  const finish = (proof, cookie, browserOrigin = origin) => local('/api/access/complete', { origin: browserOrigin, cookie }, { proof })
  assert.deepEqual(JSON.parse((await local('/api/session')).body), { method: 'cloudflare-access' })
  assert.equal((await local('/api/config')).status, 401)
  assert.equal((await local('/login', { origin: publicOrigin }, {})).status, 403)
  assert.equal((await local('/healthz', { 'cf-ray': 'proxy' })).status, 404)
  assert.equal((await local('/api/session', { 'cf-access-jwt-assertion': token() })).status, 403)
  assert.equal((await local('/', { host: accessLogin.host, 'cf-access-jwt-assertion': token() })).status, 403)
  assert.equal((await local('/complete-login', { origin }, {})).status, 403)
  await assert.rejects(stat(directory + '/.local/admin-identity/admin.sqlite'), { code: 'ENOENT' })
  assert.equal((await local('/api/preview-records')).status, 401)
  for (const path of ['/', '/healthz', '/assets/main.js', '/api/config', '/api/session', '/api/preview-records', '/projects']) {
    assert.equal((await remote(path, token())).status, 404, path)
  }
  assert.equal((await remote('/login', token(), { origin: publicOrigin }, {})).status, 404)

  const first = await start()
  const second = await start()
  assert.equal((await remote(first.path)).status, 403)
  assert.equal((await remote(first.path, token(), { host: 'other.example.test' })).status, 404)
  assert.equal((await remote(first.path, token({ email: 'wrong@example.test' }))).status, 403)
  assert.equal((await remote(first.path, token({ aud: ['wrong-audience'] }))).status, 403)
  assert.equal((await remote(first.path, token({ exp: 1 }))).status, 403)
  assert.equal((await remote(first.path, token().replace(/\.[^.]+$/, '.Zm9yZ2Vk'))).status, 403)
  assert.equal((await remote(first.path + '&redirect=https://other.example.test', token())).status, 404)

  const verified = await Promise.all([remote(first.path, token()), remote(first.path, token())])
  assert.deepEqual(verified.map((response) => response.status).sort(), [303, 410])
  const response = verified.find((entry) => entry.status === 303)
  assert.equal(response.headers['set-cookie'], undefined)
  assert.equal(response.headers['referrer-policy'], 'no-referrer')
  const returned = new URL(response.headers.location)
  assert.equal(returned.origin, origin)
  assert.equal(returned.pathname + returned.search, '/')
  assert.match(returned.hash, /^#access=[\w-]{43}\.[\w-]{43}$/)
  const proof = returned.hash.slice('#access='.length)
  assert.equal((await finish(proof, '')).status, 403)
  assert.equal((await finish(proof, second.cookie)).status, 403)
  assert.equal((await finish(proof, first.cookie, publicOrigin)).status, 403)
  assert.equal((await local('/api/config', { cookie: first.cookie })).status, 401)
  const completions = await Promise.all([finish(proof, first.cookie), finish(proof, first.cookie)])
  assert.deepEqual(completions.map((entry) => entry.status).sort(), [200, 403])
  const [cleared, session] = cookies(completions.find((entry) => entry.status === 200))
  assert.match(cleared, /=$/)
  const headers = { cookie: session }
  assert.equal((await local('/api/preview-records?limit=101', headers)).status, 400)
  assert.equal((await local('/api/preview-records', headers)).status, 503)
  const catalog = directory + '/state/public/.preview-catalog'
  await mkdir(catalog, { recursive: true })
  const database = new DatabaseSync(catalog + '/metadata.sqlite')
  try {
    database.exec(`
      PRAGMA user_version = 1;
      CREATE TABLE preview_records (repository_id TEXT, pr TEXT, entry TEXT, deployed_at REAL, deleted_at REAL, record TEXT);
      INSERT INTO preview_records VALUES ('101', '1', '', 1, NULL, '{"repository":"example/demo"}');
    `)
  } finally {
    database.close()
  }
  const records = await local('/api/preview-records?repository=101', headers)
  assert.equal(records.status, 200)
  assert.deepEqual(JSON.parse(records.body).records, [
    { repositoryId: '101', pr: '1', entry: '', record: { repository: 'example/demo' } },
  ])
  assert.equal((await remote('/api/preview-records', token(), headers)).status, 404)
  const status = JSON.parse((await local('/api/session', headers)).body)
  assert.equal(status.user, access.email)
  assert.equal(status.role, 'owner')
  assert.ok(status.sessionRemainingMs > 0 && status.sessionRemainingMs <= 300_000)
  assert.equal((await local('/api/config', headers)).status, 200)
  assert.equal((await local('/api/accounts', headers)).status, 403)
  assert.equal((await local('/api/admin-access/import', { ...headers, origin }, {})).status, 403)
  assert.equal((await remote('/api/config', token(), headers)).status, 404)
  const stored = directory + '/.local/admin-ssh-access-session-' + port + '.json'
  assert.equal((await stat(stored)).mode & 0o777, 0o600)
  const contents = await readFile(stored, 'utf8')
  assert.ok(!contents.includes(proof) && !contents.includes(session.split('=')[1]))

  await new Promise((resolve) => server.close(resolve))
  server = startServer()
  await once(server, 'listening')
  assert.equal((await local('/api/config', headers)).status, 200)
  assert.equal((await remote(second.path, token())).status, 410)
  const now = Date.now
  t.mock.method(Date, 'now', () => now() + 301_000)
  assert.equal((await local('/api/config', headers)).status, 401)
  const third = await start()
  const thirdResponse = await remote(third.path, token())
  const thirdProof = new URL(thirdResponse.headers.location).hash.slice('#access='.length)
  const authenticated = await finish(thirdProof, third.cookie)
  assert.equal(authenticated.status, 200)
  const active = { origin, cookie: cookies(authenticated)[1] }
  assert.equal((await local('/logout', active, {})).status, 200)
  assert.equal((await local('/api/config', active)).status, 401)
  await assert.rejects(stat(stored), { code: 'ENOENT' })
})

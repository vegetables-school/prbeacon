import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'

import { accessIdentityVerifier, readAccessConfig } from '../bin/admin-access.mjs'
import { readAccessLogin } from '../bin/admin-access-login.mjs'
import { serveAdmin } from '../bin/admin.mjs'
import { saveReleaseSource } from '../bin/releases.mjs'

const access = readAccessConfig({
  PRBEACON_ACCESS_LOGIN_HOST: 'admin.example.test',
  PRBEACON_ACCESS_LOGIN_TEAM: 'example.cloudflareaccess.com',
  PRBEACON_ACCESS_LOGIN_AUD: '1'.repeat(64),
  PRBEACON_ACCESS_LOGIN_EMAIL: 'owner@example.test',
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
  assert.throws(() => readAccessConfig({}), /应用 AUD/)
  assert.throws(() => readAccessConfig({ PRBEACON_ACCESS_LOGIN_HOST: 'admin.example.test' }), /应用 AUD/)
  let fetched = 0
  const verify = accessIdentityVerifier(access, async (url) => {
    fetched++
    return keys(url)
  })
  assert.equal((await verify(token())).subject, 'owner-id')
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

test('Access MFA mode isolates the callback, hands off once to the original browser and persists only the local session', async (t) => {
  const directory = await mkdtemp('/tmp/prbeacon-ssh-access-')
  saveReleaseSource(directory, 'example-org/prbeacon')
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
  assert.throws(() => readAccessLogin({}), /应用 AUD/)
  assert.throws(() => readAccessLogin({ ...env, PRBEACON_ACCESS_LOGIN_PORT: '443' }), /回调端口/)
  assert.throws(() => readAccessLogin({ ...env, PRBEACON_ACCESS_LOGIN_TEAM: 'example.test' }), /团队域名/)
  const accessLogin = readAccessLogin(env)
  assert.throws(() => serveAdmin({ directory, port, accessLogin: { ...accessLogin, port } }), /端口必须/)
  let expectedToken
  let stableQueries = 0
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === 'https://api.github.com/repos/example-org/prbeacon/releases/latest') {
      stableQueries++
      return new Response(null, { status: 404 })
    }
    if (url === 'https://api.github.com/repos/example-org/prbeacon/pulls?state=open&per_page=10&page=1') {
      return Response.json([])
    }
    assert.equal(new URL(url).hostname, 'ghcr.io')
    if (new URL(url).pathname === '/token') {
      return options.headers?.Authorization === 'Basic ' + Buffer.from('fixture-reader:' + expectedToken).toString('base64')
        ? Response.json({ token: 'pull-token' }) : new Response(expectedToken, { status: 403 })
    }
    assert.equal(options.headers.Authorization, 'Bearer pull-token')
    return new Response(null, { status: 404 })
  })
  const startServer = () => serveAdmin({ directory, port, accessLogin, fetchAccessKeys: keys,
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
  assert.equal((await local('/complete-login', { origin }, {})).status, 401)
  assert.equal((await local('/api/preview-records')).status, 401)
  assert.equal((await local('/api/manual-sites')).status, 401)
  assert.equal((await local('/api/manual-domains')).status, 401)
  assert.equal((await local('/api/manual-domains', { origin }, { label: 'demo' })).status, 401)
  assert.equal((await local('/api/manual-sites/deploy', { origin }, {})).status, 401)
  assert.equal((await local('/api/manual-sites/manage', { origin }, {})).status, 401)
  for (const path of ['/', '/healthz', '/assets/main.js', '/api/config', '/api/session', '/api/preview-records', '/projects', '/api/manual-sites', '/api/manual-domains', '/sites']) {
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
  for (const route of ['/api/manual-sites/deploy', '/api/manual-sites/manage', '/api/manual-domains', '/api/worker-usage', '/api/updates/automatic', '/api/updates/check-stable', '/api/updates/check-preview']) {
    assert.equal((await local(route, { ...headers, origin: publicOrigin }, {})).status, 403)
    assert.equal((await remote(route, token(), { origin: publicOrigin }, {})).status, 404)
  }
  const policy = { repository: 'example-org/prbeacon', channel: 'preview', enabled: '1', minutes: '10' }
  assert.equal((await local('/api/updates/automatic', { origin }, policy)).status, 401)
  assert.equal((await local('/api/updates/automatic', { ...headers, origin }, policy)).status, 409)
  assert.equal((await local('/api/updates/automatic', { ...headers, origin }, { ...policy, enabled: '0' })).status, 200)
  const ghcr = { repository: 'example-org/prbeacon', username: 'fixture-reader', token: 'ghp_fixture' }
  const credentialPath = '/api/updates/ghcr-credentials'
  assert.equal((await remote(credentialPath, token(), { origin: publicOrigin }, ghcr)).status, 404)
  assert.equal((await local(credentialPath, { origin }, ghcr)).status, 401)
  assert.equal((await local(credentialPath, { ...headers, origin: publicOrigin }, ghcr)).status, 403)
  assert.equal((await local(credentialPath, { ...headers, origin }, { ...ghcr, repository: 'other/prbeacon' })).status, 409)
  assert.equal((await local('/api/audit')).status, 401)
  expectedToken = ghcr.token
  for (let attempt = 0; attempt < 2; attempt++) {
    const checked = await local('/api/updates/check-stable', { ...headers, origin }, {})
    assert.deepEqual(JSON.parse(checked.body), { candidate: null })
  }
  assert.equal(stableQueries, 2)
  const saved = await local(credentialPath, { ...headers, origin }, ghcr)
  assert.equal(saved.status, 200)
  assert.deepEqual(JSON.parse(saved.body), { ghcrCredentialsConfigured: true })
  assert.equal((await stat(join(directory, '.local', 'ghcr-example-org@prbeacon.credentials'))).mode & 0o777, 0o600)
  const checkGhcr = () => local('/api/updates/check-preview', { ...headers, origin }, {})
  const [formal, preview, tests] = await Promise.all([
    local('/api/updates/check-stable', { ...headers, origin }, {}),
    checkGhcr(),
    local('/api/updates/test-builds?page=1', headers),
  ])
  assert.deepEqual(JSON.parse(formal.body), { candidate: null })
  assert.deepEqual(JSON.parse(preview.body), { candidate: null })
  assert.deepEqual(JSON.parse(tests.body), { pulls: [], page: 1, hasNext: false })
  assert.equal(stableQueries, 3)
  const updateStatus = JSON.parse((await local('/api/updates/status', headers)).body)
  assert.equal(updateStatus.automatic.nextAt, null)
  assert.equal(updateStatus.status, null)
  expectedToken = 'ghp_fixture_rotated'
  const denied = await checkGhcr()
  assert.equal(denied.status, 502)
  assert.ok(!denied.body.includes(expectedToken))
  assert.equal((await local(credentialPath, { ...headers, origin }, { ...ghcr, token: expectedToken })).status, 200)
  assert.deepEqual(JSON.parse((await checkGhcr()).body), { candidate: null })
  const audit = await local('/api/audit?action=update-ghcr-credentials', headers)
  assert.equal(audit.status, 200)
  const { events } = JSON.parse(audit.body)
  assert.equal(events.length, 2)
  assert.ok(events.every((event) => event.actor === access.email && event.target === ghcr.repository))
  assert.ok(!audit.body.includes(ghcr.token))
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
  const applied = join(directory, '.local/configurations/config-Domain')
  await mkdir(applied, { recursive: true })
  await writeFile(join(applied, '.env'), 'PREVIEW_BASE_DOMAIN=preview.applied.example.test\n', { mode: 0o600 })
  await writeFile(join(directory, '.local/active-config'), 'config-Domain')
  await writeFile(join(directory, '.env'), 'PREVIEW_ROOT_DOMAIN=draft.example.test\n', { mode: 0o600 })
  const domains = JSON.parse((await local('/api/config', headers)).body)
  assert.equal(domains.previewDomain, 'draft.example.test')
  assert.equal(JSON.parse((await local('/api/manual-domains', headers)).body).rootDomain, 'applied.example.test', 'domain groups use applied configuration, not the unsaved draft')
  assert.equal((await local('/api/accounts', headers)).status, 404)
  assert.equal((await local('/api/admin-access/import', { ...headers, origin }, {})).status, 404)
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

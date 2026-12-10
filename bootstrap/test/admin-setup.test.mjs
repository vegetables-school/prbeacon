import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHmac, generateKeyPairSync, sign, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

import { openAdminAccounts } from '../bin/admin-accounts.mjs'
import { inspectCloudflare } from '../bin/admin-cloudflare.mjs'
import { serveAdmin } from '../bin/admin.mjs'

const host = 'admin.example.test'
const team = 'example.cloudflareaccess.com'
const email = 'owner@example.test'
const audience = '1'.repeat(64)
const account = '/accounts/' + 'a'.repeat(32)
const zone = '/zones/' + 'b'.repeat(32)
const app = '/access/apps/' + 'c'.repeat(32)
const rules = '/rulesets/phases/http_request_firewall_custom/entrypoint'
const tunnel = '12345678-1234-1234-1234-123456789012'
const token = 'test-only-token'
const setupAdmin = { allowedUser: 'owner', clientId: 'fixture' }

async function fixture(t, port) {
  const directory = await mkdtemp('/tmp/prbeacon-setup-')
  t.after(() => rm(directory, { recursive: true, force: true }))
  const certPath = join(directory, 'certificate.pem')
  execFileSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1',
    '-subj', '/CN=Example', '-keyout', join(directory, 'key.pem'), '-out', certPath], { stdio: 'ignore' })
  const certificate = await readFile(certPath, 'utf8')
  const fingerprint = new X509Certificate(certificate).fingerprint256.toLowerCase()
  const expression = '(http.host eq "' + host + '" and (not cf.tls_client_auth.cert_verified or cf.tls_client_auth.cert_revoked or not (lower(cf.tls_client_auth.cert_fingerprint_sha256) in {"' +
    fingerprint.replaceAll(':', '') + '" "' + fingerprint + '"})))'
  const responses = new Map([
    ['/zones?name=' + host, []],
    ['/zones?name=example.test', [{ name: 'example.test', status: 'active', id: zone.split('/').at(-1), account: { id: account.split('/').at(-1) } }]],
    [account + '/access/organizations', { auth_domain: team }],
    [account + '/access/apps', [{ id: app.split('/').at(-1), type: 'self_hosted', name: 'Example Admin',
      destinations: [{ type: 'public', uri: host }], aud: audience, session_duration: '24h',
      mfa_config: { mfa_disabled: false, allowed_authenticators: ['totp'], session_duration: '8h' } }]],
    [account + app + '/policies', [{ decision: 'allow', include: [{ email: { email } }], require: [], exclude: [] }]],
    [zone + '/dns_records', [{ name: host, type: 'CNAME', proxied: true, content: tunnel + '.cfargotunnel.com' }]],
    [zone + '/client_certificates', [{ status: 'active', certificate }]],
    [zone + '/certificate_authorities/hostname_associations', { hostnames: [host] }],
    [zone + rules, { rules: [{ enabled: true, action: 'block', expression }] }],
    [account + rules, { rules: [] }],
    [account + '/cfd_tunnel/' + tunnel + '/configurations', { config: { ingress: [
      { hostname: host, service: 'http://127.0.0.1:' + port, originRequest: {
        access: { required: true, teamName: 'example', audTag: [audience] },
      } }, { service: 'http_status:404' },
    ] } }],
  ])
  async function fetchCloudflare(input, options) {
    const url = new URL(input)
    assert.equal(url.origin, 'https://api.cloudflare.com')
    assert.equal(options.method, 'GET')
    assert.equal(options.headers.Authorization, 'Bearer ' + token)
    const path = url.pathname.slice('/client/v4'.length)
    const key = path === '/zones' ? path + url.search : path
    assert.ok(responses.has(key), key)
    return Response.json({ success: true, result: responses.get(key) })
  }
  return { directory, responses, fetchCloudflare }
}

test('imports existing Cloudflare settings by GET and rejects missing MFA, certificate or safe tunnel routing', async (t) => {
  const port = 18967
  const { responses, fetchCloudflare } = await fixture(t, port)
  const inspect = () => inspectCloudflare({ host, token, port }, fetchCloudflare)
  const result = await inspect()
  assert.deepEqual(result.access, { host, issuer: 'https://' + team, audience, email })
  assert.equal(result.summary.mfaDuration, '8h')
  assert.ok(result.summary.certificateExpiresAt)

  async function reject(path, transform, message) {
    const original = responses.get(path)
    responses.set(path, transform(original))
    try {
      await assert.rejects(inspect(), message)
    } finally {
      responses.set(path, original)
    }
  }
  await reject(account + '/access/apps', ([item]) => [{ ...item, mfa_config: undefined }], /TOTP/)
  await reject(account + app + '/policies', (items) => [...items, { decision: 'bypass' }], /绕过/)
  await reject(zone + '/certificate_authorities/hostname_associations', () => ({ hostnames: [] }), /关联/)
  await reject(zone + rules, () => ({ rules: [] }), /证书阻止规则/)
  await reject(zone + '/client_certificates', ([item]) => [{ ...item, status: 'revoked' }], /当前有效/)
  await reject(zone + '/dns_records', ([item]) => [{ ...item, proxied: false }], /代理 CNAME/)
  await reject(account + '/cfd_tunnel/' + tunnel + '/configurations', ({ config }) => ({
    config: { ingress: [{ ...config.ingress[0], service: 'http://127.0.0.1:1234' }] },
  }), /本机后台端口/)
})

test('Authy accounts, invitations, revocation and recovery remain independent of the Cloudflare GitHub flow', async (t) => {
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address()
  await new Promise((resolve) => probe.close(resolve))
  const { directory, fetchCloudflare } = await fixture(t, port)
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const key = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key', alg: 'RS256', use: 'sig' }
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const now = Date.now
  let offset = 0
  t.mock.method(Date, 'now', () => now() + offset)
  let githubLogin = 'different-user'
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (url.endsWith('/device/code')) return Response.json({ device_code: 'device', user_code: 'TEST-123', interval: 1, expires_in: 60 })
    if (url.endsWith('/oauth/access_token')) return Response.json({ access_token: 'fixture-user-access' })
    assert.equal(url, 'https://api.github.com/user')
    return Response.json({ login: githubLogin })
  })
  let setupCode
  const startServer = () => serveAdmin({ directory, port, fetchCloudflare,
    fetchAccessKeys: async () => Response.json({ keys: [key] }), onSetupCode: (value) => { setupCode = value },
  })
  let server = startServer()
  t.after(() => new Promise((resolve) => server.close(resolve)))
  await once(server, 'listening')
  const local = { origin: 'http://127.0.0.1:' + port }
  const claims = encode({ type: 'app', iss: 'https://' + team, aud: [audience], sub: 'fixture-owner', email,
    exp: Math.floor(Date.now() / 1000) + 1800 })
  const signed = encode({ kid: key.kid, alg: key.alg }) + '.' + claims
  const remote = { host, origin: 'https://' + host,
    'cf-access-jwt-assertion': signed + '.' + sign('RSA-SHA256', Buffer.from(signed), privateKey).toString('base64url'),
  }
  function call(path, headers = local, fields) {
    return new Promise((resolve, reject) => {
      const form = fields && new URLSearchParams(fields).toString()
      const req = request({ host: '127.0.0.1', port, path, agent: false, method: fields ? 'POST' : 'GET',
        headers: fields ? { 'content-type': 'application/x-www-form-urlencoded', ...headers } : headers,
      }, (res) => {
        let data = ''
        res.setEncoding('utf8').on('data', (chunk) => { data += chunk })
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data), cookies: res.headers['set-cookie'] ?? [] }))
      })
      req.on('error', reject)
      req.end(form)
    })
  }
  const withCookie = (headers, result, pattern) => ({ ...headers,
    cookie: result.cookies.find((cookie) => pattern.test(cookie)).split(';')[0] })
  assert.deepEqual((await call('/api/session')).body, { method: 'authy', setup: true })
  assert.equal((await call('/api/config')).status, 401)
  assert.equal((await call('/api/authy/enroll', remote, { name: 'owner', setupCode })).status, 403)
  assert.equal((await call('/api/authy/enroll', { ...local, 'cf-ray': 'fixture' }, { name: 'owner', setupCode })).status, 403)
  assert.equal((await call('/api/authy/enroll', local, { name: 'owner', setupCode: 'wrong' })).status, 403)
  assert.equal((await call('/api/authy/enroll', { origin: 'https://other.test' }, { name: 'owner', setupCode })).status, 403)

  function code(secret) {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
    const bits = Array.from(secret, (c) => alphabet.indexOf(c).toString(2).padStart(5, '0')).join('')
    const key = Buffer.from(bits.match(/.{8}/g).map((part) => parseInt(part, 2)))
    const counter = Buffer.alloc(8)
    counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)))
    const digest = createHmac('sha1', key).update(counter).digest()
    return String((digest.readUInt32BE(digest.at(-1) & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0')
  }
  async function authorizeGithub(path, headers, fields) {
    const initiated = await call(path, headers, fields)
    assert.equal(initiated.status, 200, JSON.stringify(initiated.body))
    const flow = withCookie(headers, initiated, /pr_preview_device_/)
    assert.equal((await call('/api/session', flow)).body.flow.userCode, 'TEST-123')
    offset += 1000
    return call('/complete-login', flow, {})
  }
  const enrollment = (await call('/api/authy/enroll', local, { name: 'owner', setupCode })).body
  const valid = code(enrollment.secret)
  const wrong = valid === '000000' ? '000001' : '000000'
  assert.equal((await call('/api/authy/confirm', local, { ticket: enrollment.ticket, code: wrong })).status, 401)
  assert.equal((await call('/api/session')).body.setup, true)
  const completed = await call('/api/authy/confirm', local, { ticket: enrollment.ticket, code: valid })
  assert.equal(completed.body.user, 'owner')
  assert.equal(completed.body.role, 'owner')
  assert.equal(completed.body.recoveryCodes.length, 6)
  assert.equal((await call('/api/authy/login', local, { name: 'owner', code: valid })).status, 401)
  const signedLocal = withCookie(local, completed, /^prbeacon_authy_/)
  assert.match(completed.cookies[0], /HttpOnly; SameSite=Strict/)
  const dbPath = join(directory, '.local/admin-identity/admin.sqlite')
  const keyPath = join(directory, '.local/admin-auth.key')
  assert.equal((await stat(dbPath)).mode & 0o777, 0o600)
  assert.equal((await stat(keyPath)).mode & 0o777, 0o600)
  const disk = await readFile(dbPath)
  for (const sensitive of [enrollment.secret, enrollment.ticket, completed.body.recoveryCodes[0], signedLocal.cookie.split('=')[1]]) {
    assert.equal(disk.includes(sensitive), false)
  }
  assert.equal((await call('/api/authy/enroll', local, { name: 'another', setupCode })).status, 403)
  assert.equal((await call('/api/config', signedLocal)).status, 200)
  await mkdir(join(directory, 'bootstrap/bin'), { recursive: true })
  await mkdir(join(directory, 'bootstrap/admin-ui/dist'), { recursive: true })
  await writeFile(join(directory, 'bootstrap/bin/admin-service.mjs'), '')
  await writeFile(join(directory, 'bootstrap/admin-ui/dist/index.html'), '')
  assert.equal((await call('/api/status', local, {})).status, 401)
  assert.equal((await call('/api/status', signedLocal, {})).status, 202)
  let diagnostics
  for (let attempt = 0; attempt < 40; attempt++) {
    const result = (await call('/api/config', signedLocal)).body
    if (!result.busy) {
      diagnostics = result.result?.diagnostics
      break
    }
    await delay(100)
  }
  assert.equal(diagnostics?.find(({ name }) => name === '本机后台')?.state, 'OK')
  assert.equal(diagnostics?.find(({ name }) => name === '公开发布')?.state, 'INFO')

  function ownerCode(secret = enrollment.secret) {
    offset += 30_000
    return code(secret)
  }

  assert.equal((await call('/api/updates/source', signedLocal, { repository: 'example-org/prbeacon' })).status, 403)
  const updated = await call('/api/updates/source', signedLocal, { repository: 'example-org/prbeacon', ownerCode: ownerCode() })
  assert.equal(updated.status, 200)
  assert.equal(updated.body.repository, 'example-org/prbeacon')
  assert.equal((await call('/api/accounts/invite', signedLocal, { name: 'member' })).status, 403)
  assert.equal((await call('/api/accounts/invite', signedLocal, { name: 'member', ownerCode: valid })).status, 403)
  const firstInvite = (await call('/api/accounts/invite', signedLocal, { name: 'member', ownerCode: ownerCode() })).body
  assert.equal((await call('/api/accounts', signedLocal)).body.users.find((entry) => entry.name === 'member').inviteExpiresAt, firstInvite.expires)
  const invitation = (await call('/api/accounts/invite', signedLocal, { name: 'member', ownerCode: ownerCode() })).body.invitation
  assert.notEqual(invitation, firstInvite.invitation)
  assert.equal((await call('/api/authy/enroll', local, { name: 'member', invitation: firstInvite.invitation })).status, 403)
  const memberEnroll = (await call('/api/authy/enroll', local, { name: 'member', invitation })).body
  const joined = await call('/api/authy/confirm', local, { ticket: memberEnroll.ticket, code: code(memberEnroll.secret) })
  const member = withCookie(local, joined, /^prbeacon_authy_/)
  assert.equal(joined.body.role, 'admin')
  assert.equal((await call('/api/authy/enroll', local, { name: 'member', invitation })).status, 403)
  assert.equal((await call('/api/accounts', member)).status, 403)
  assert.equal((await call('/api/apply', member, {})).status, 403)
  assert.equal((await call('/api/accounts/invite', member, { name: 'other', ownerCode: code(memberEnroll.secret) })).status, 403)
  for (const headers of [member, signedLocal]) {
    assert.equal((await call('/api/manage-preview', headers, { operation: 'delete', repositoryId: '101', pr: '4', release: 'fixture' })).status, 403)
  }
  assert.equal((await call('/api/config', member)).status, 200)
  const management = await call('/api/manage-preview', member, {
    operation: 'unpublish', repositoryId: '101', pr: '4', release: 'a'.repeat(40) + '-1-1-' + 'b'.repeat(64),
  })
  assert.equal(management.status, 202)
  const deadline = Date.now() + 3000
  while ((await call('/api/config', signedLocal)).body.busy) {
    assert.ok(Date.now() < deadline, 'preview operation did not finish')
    await delay(25)
  }
  const audit = (await call('/api/accounts', signedLocal)).body.events
  assert.ok(audit.some((entry) => entry.actor === 'member' && entry.action === 'preview-unpublish' &&
    entry.target === '101/PR-4' && entry.outcome === 'failed'), 'missing audit for the preview operation on this empty install')
  offset += 30_000
  const attempts = await Promise.all(Array.from({ length: 2 }, () =>
    call('/api/authy/login', local, { name: 'member', code: code(memberEnroll.secret) })))
  assert.deepEqual(attempts.map((item) => item.status).sort(), [200, 401])
  const secondMember = withCookie(local, attempts.find((item) => item.status === 200), /^prbeacon_authy_/)
  assert.equal((await call('/api/config', member)).status, 200)
  assert.equal((await call('/api/config', secondMember)).status, 200)
  assert.equal((await call('/api/accounts/disable', signedLocal, { name: 'member' })).status, 403)
  assert.equal((await call('/api/config', secondMember)).status, 200)
  assert.equal((await call('/api/accounts/disable', signedLocal, { name: 'member', ownerCode: ownerCode() })).status, 200)
  assert.equal((await call('/api/config', member)).status, 401)
  assert.equal((await call('/api/config', secondMember)).status, 401)
  assert.equal((await call('/api/config', signedLocal)).status, 200)
  const { events } = (await call('/api/accounts', signedLocal)).body
  assert.ok(events.some((entry) => entry.actor === 'owner' && entry.action === 'disable-user' && entry.target === 'member'))
  assert.ok(events.some((entry) => entry.action === 'reissue-invite' && entry.target === 'member'))
  const filtered = (await call('/api/accounts?actor=member&action=preview-unpublish&outcome=failed', signedLocal)).body.events
  assert.equal(filtered.length, 1)
  assert.equal(filtered[0].target, '101/PR-4')

  const osConfig = join(directory, '.local/admin-public-access.json')
  const inspect = await call('/api/admin-access/import', signedLocal, { host, token, githubUser: setupAdmin.allowedUser, githubClientId: setupAdmin.clientId })
  assert.equal(inspect.status, 200, JSON.stringify(inspect.body))
  assert.equal(inspect.body.enabled, false)
  assert.equal(inspect.body.candidate.verified, false)
  await assert.rejects(stat(osConfig), { code: 'ENOENT' })
  assert.equal((await call('/api/admin-access/enable', signedLocal, {})).status, 409)
  assert.equal((await call('/api/session', { host })).status, 403)
  assert.equal((await call('/api/config', { ...remote, cookie: signedLocal.cookie })).status, 401)
  githubLogin = 'wrong-owner'
  assert.equal((await authorizeGithub('/login', remote, {})).status, 403)
  assert.equal((await call('/api/admin-access/enable', signedLocal, {})).status, 409)
  githubLogin = 'owner'
  const verified = await authorizeGithub('/login', remote, {})
  assert.equal(verified.body.pendingPublicActivation, true)
  const signedRemote = withCookie(remote, verified, /^__Host-pr_preview_admin_/)
  assert.equal((await call('/api/config', signedRemote)).status, 403)
  assert.equal((await call('/api/admin-access/enable', signedRemote, {})).status, 403)

  const stale = ownerCode()
  assert.equal((await call('/api/admin-access/enable', signedLocal, { selection: 'different', ownerCode: stale })).status, 409)
  assert.equal((await call('/api/admin-access/enable', signedLocal, { selection: inspect.body.candidate.selection })).status, 403)
  const active = await call('/api/admin-access/enable', signedLocal, { selection: inspect.body.candidate.selection, ownerCode: stale })
  assert.deepEqual(active.body, { editable: true, enabled: true, host, candidate: null, needsGithub: true })
  assert.deepEqual(JSON.parse(await readFile(osConfig, 'utf8')), { host, team, audience, email, github: setupAdmin })
  assert.equal((await call('/api/config', signedLocal)).status, 200)
  assert.equal((await call('/api/config', signedRemote)).status, 200)
  assert.equal((await call('/api/config', { ...signedRemote, 'cf-access-jwt-assertion': 'invalid' })).status, 403)
  await new Promise((resolve) => server.close(resolve))
  server = startServer()
  await once(server, 'listening')
  assert.equal((await call('/api/config', signedLocal)).status, 200)
  assert.equal((await call('/api/config', signedRemote)).status, 200)
  const recovery = completed.body.recoveryCodes[0]
  const resetting = await call('/api/authy/recover', local, { name: 'owner', code: recovery })
  assert.equal(resetting.status, 200)
  assert.equal((await call('/api/authy/recover', local, { name: 'owner', code: recovery })).status, 401)
  assert.equal((await call('/api/config', signedLocal)).status, 401)
  const restarted = await call('/api/authy/confirm', local, { ticket: resetting.body.ticket, code: code(resetting.body.secret) })
  assert.equal(restarted.status, 200)
  const recovered = withCookie(local, restarted, /^prbeacon_authy_/)
  for (let attempt = 0; attempt < 40; attempt++) {
    assert.equal((await call('/api/authy/login', local, { name: 'unknown-' + attempt, code: 'invalid' })).status, 401)
  }
  assert.equal((await call('/api/authy/login', local, { name: 'another-unknown', code: 'invalid' })).status, 429)
  const ownerLogin = await call('/api/authy/login', local, { name: 'owner', code: ownerCode(resetting.body.secret) })
  assert.equal(ownerLogin.status, 200)
  for (let attempt = 0; attempt < 6; attempt++) {
    assert.equal((await call('/api/authy/login', local, { name: 'owner', code: 'invalid' })).status, 401)
  }
  assert.equal((await call('/api/authy/login', local, { name: 'owner', code: 'invalid' })).status, 429)
  const recoverWhileLimited = await call('/api/authy/recover', local, { name: 'owner', code: restarted.body.recoveryCodes[0] })
  assert.equal(recoverWhileLimited.status, 200, 'login quota must not block recovery')
  const rebound = await call('/api/authy/confirm', local, { ticket: recoverWhileLimited.body.ticket, code: code(recoverWhileLimited.body.secret) })
  assert.equal(rebound.status, 200)
  const consoleAccounts = openAdminAccounts(directory)
  assert.throws(() => consoleAccounts.consoleRecovery('member'), /所有者/)
  const consoleCode = consoleAccounts.consoleRecovery('owner')
  consoleAccounts.close()
  assert.equal((await call('/api/config', recovered)).status, 401)
  const consoleEnrollment = (await call('/api/authy/recover', local, { name: 'owner', code: consoleCode })).body
  assert.ok(consoleEnrollment.secret)
  const restored = await call('/api/authy/confirm', local, { ticket: consoleEnrollment.ticket, code: code(consoleEnrollment.secret) })
  assert.equal(restored.status, 200)
  const validAgain = withCookie(local, restored, /^prbeacon_authy_/)
  const pendingBackup = await call('/api/accounts/invite', validAgain, { name: 'backup-invite', ownerCode: ownerCode(consoleEnrollment.secret) })
  assert.equal(pendingBackup.status, 200)

  const restoredDirectory = join(directory, 'restored')
  const restoredState = join(restoredDirectory, '.local', 'admin-identity')
  await mkdir(restoredState, { recursive: true, mode: 0o700 })
  const restoredDb = join(restoredState, 'admin.sqlite')
  const snapshot = new DatabaseSync(dbPath)
  try {
    await backup(snapshot, restoredDb)
  } finally {
    snapshot.close()
  }
  await chmod(restoredDb, 0o600)
  assert.throws(() => openAdminAccounts(restoredDirectory), /加密密钥缺失/)
  await copyFile(keyPath, join(restoredDirectory, '.local', 'admin-auth.key'))
  await chmod(join(restoredDirectory, '.local', 'admin-auth.key'), 0o600)
  execFileSync(process.execPath, [fileURLToPath(new URL('../bin/prbeacon.mjs', import.meta.url)), 'reset-restored-sessions', '--dir', restoredDirectory])
  const restoredAccounts = openAdminAccounts(restoredDirectory)
  try {
    assert.equal(restoredAccounts.session(validAgain.cookie.split('=')[1]), undefined)
    assert.throws(() => restoredAccounts.enroll('backup-invite', pendingBackup.body.invitation, false), /邀请已失效/)
    assert.ok(restoredAccounts.users().some((entry) => entry.name === 'member' && !entry.enabled))
    assert.ok(restoredAccounts.events({ action: 'restore-auth-state' }).length === 1)
    assert.ok(restoredAccounts.login('owner', ownerCode(consoleEnrollment.secret)), 'encrypted TOTP key should survive a verified restore')
  } finally {
    restoredAccounts.close()
  }
  offset += 8 * 60 * 60 * 1000
  assert.equal((await call('/api/config', validAgain)).status, 401)
})

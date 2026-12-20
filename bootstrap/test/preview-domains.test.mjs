import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { domainManager, usageStatus, workerSettings } from '../bin/preview-domains.mjs'
import { createManualDomain, listManualDomains, grantManualDomain, serveRepositoryDomains } from '../bin/cloudflare-domains.mjs'
import worker from '../workers/preview.ts'

const cfg = { account: 'a'.repeat(32), zone: 'b'.repeat(32), service: 'preview', domain: 'example.test' }
const host = 'pr-4.org-repo.example.test'
const manual = 'web.demos.example.test'
const hour = 3600_000
const env = { ROOT_DOMAIN: cfg.domain, ORIGIN_SECRET: 'f'.repeat(64) }

function fixture(t, options = {}) {
  const root = mkdtempSync('/tmp/pb-domains-')
  const path = join(root, 'state/public/.preview-catalog')
  mkdirSync(path, { recursive: true })
  const db = new DatabaseSync(join(path, 'metadata.sqlite'))
  db.exec(`CREATE TABLE preview_records (repository_id TEXT, pr TEXT, entry TEXT, record TEXT);
    CREATE TABLE manual_sites (slug TEXT, record TEXT, pending TEXT)`)
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }) })
  const state = { root, db, domains: [], writes: [], dns: [], ready: true, now: Date.UTC(2026, 0, 1, 10), requests: 100 }
  let sequence = 0
  const endpoint = 'accounts/' + cfg.account + '/workers/domains'
  async function api(path, body, method) {
    if (path === 'graphql') {
      if (state.requests === null) throw new Error('missing analytics permission')
      return { viewer: { accounts: [{ workersInvocationsAdaptive: [{ sum: { requests: state.requests } }] }] } }
    }
    if (path.startsWith('zones/' + cfg.zone + '/dns_records?')) return state.dns
    if (path === endpoint + '?zone_id=' + cfg.zone) return state.domains.slice()
    if (method === 'PUT' && path === endpoint) {
      const entry = { ...body, id: (++sequence).toString(16).padStart(state.idLength ?? 32, '0') }
      if (state.cert) entry.cert_id = state.cert
      state.domains.push(entry)
      state.writes.push('PUT ' + body.hostname)
      return entry
    }
    const existing = state.domains.find(d => path === endpoint + '/' + d.id)
    assert.ok(existing, path)
    if (method === 'DELETE') {
      if (existing.hostname === state.failDelete) throw new Error('transient failure')
      state.writes.push('DELETE ' + existing.hostname)
      state.domains.splice(state.domains.indexOf(existing), 1)
    }
    return existing
  }
  const request = async (url, init) => {
    assert.equal(init.method, 'HEAD')
    assert.equal(init.redirect, 'manual')
    return new Response(null, { status: state.ready ? 204 : 503,
      headers: { 'cf-ray': 'test', 'x-prbeacon-worker': new URL(url).hostname } })
  }
  state.restart = () => domainManager(root, { ...cfg, ...options }, api, { request, clock: () => state.now })
  state.manager = state.restart()
  state.status = () => usageStatus(root, cfg, state.now)
  return state
}

function configure(t) {
  const { root } = fixture(t)
  const dir = join(root, '.local/configurations/config-test')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, '.env'), 'PREVIEW_BASE_DOMAIN=preview.example.test\n', { mode: 0o600 })
  writeFileSync(join(root, '.local/active-config'), 'config-test')
  writeFileSync(join(root, '.local/cloudflare-domains.json'), JSON.stringify({ root: cfg.domain, zoneId: cfg.zone }))
  writeFileSync(join(root, '.local/cloudflare.ini'), 'dns_cloudflare_api_token = fixture', { mode: 0o600 })
  const vars = { PRBEACON_WORKER_ACCOUNT_ID: cfg.account, PRBEACON_WORKER_SERVICE: cfg.service,
    PRBEACON_WORKER_SECRET: env.ORIGIN_SECRET, PRBEACON_PREVIEW_TUNNEL_ID: '00000000-0000-4000-8000-000000000001' }
  for (const [k, v] of Object.entries(vars)) {
    const prev = process.env[k]
    t.after(() => { if (prev === undefined) delete process.env[k]; else process.env[k] = prev })
    process.env[k] = v
  }
  writeFileSync(join(dir, 'repositories.json'), JSON.stringify([{ name: 'org/repo', repository_id: 42, owner_id: 17 }]), {mode: 0o600})
  return { root, vars }
}

test('Workers groups are local reservations and never order wildcard certificates', async t => {
  const { root, vars } = configure(t)
  t.mock.method(globalThis, 'fetch', async () => assert.fail('no external requests'))
  assert.equal(workerSettings({}), null)
  assert.throws(() => workerSettings({ ...vars, PRBEACON_WORKER_SECRET: '' }))
  await createManualDomain(root, 'demos')
  assert.equal(listManualDomains(root).mode, 'workers')
  await assert.rejects(createManualDomain(root, 'demos'), /占用/)
})

test('concurrent reruns reuse bindings, DNS and foreign Workers are never overwritten', async t => {
  const f = fixture(t)
  const { ensureDomain } = f.manager
  await Promise.all([ensureDomain(host, '42/4'), ensureDomain(host, '42/4'), ensureDomain(manual, 'manual/demos.web')])
  assert.deepEqual(f.writes, ['PUT ' + host, 'PUT ' + manual])
  await assert.rejects(ensureDomain(host, '43/4'), /占用/)
  f.domains[0].service = 'foreign'
  await assert.rejects(ensureDomain(host, '42/4'), /不属于/)
  f.dns.push({ type: 'CNAME' })
  await assert.rejects(ensureDomain('other.demos.example.test', 'manual/demos.other'), /同名/)
  await assert.rejects(ensureDomain('evil.other.test', '42/4'))
  assert.equal(f.writes.length, 2)
})

test('zone usage includes unrelated services; quota blocks only new addresses', async t => {
  const f = fixture(t)
  const { ensureDomain, reconcile } = f.manager
  f.domains.push(...Array.from({ length: 99 }, (_, i) => ({ hostname: i + '.example.test', zone_id: cfg.zone })))
  await ensureDomain(host, '42/4')
  assert.equal(f.status().domains, 100)
  assert.equal(f.status().domainWarning, true)
  await ensureDomain(host, '42/4')
  await assert.rejects(ensureDomain(manual, 'manual/demos.web'), /额度/)
  f.domains.splice(0, 99)
  f.requests = 80000
  await reconcile()
  assert.equal(f.status().requests, 80000)
  assert.equal(f.status().requestWarning, true)
  f.requests = null
  await reconcile()
  assert.equal(f.status().requests, null)
  assert.equal(f.status().requestWarning, false)
  f.now += 2 * hour
  assert.equal(f.status().domains, null)
})

test('a single label is manual-only, checks ownership and never replaces existing DNS', async t => {
  const f = fixture(t)
  const name = 'tdesign-playground.example.test'
  const owner = 'manual/tdesign-playground'
  await assert.rejects(f.manager.ensureDomain(name, '42/4'))
  await assert.rejects(f.manager.ensureDomain('upload.example.test', 'manual/upload'))
  f.dns.push({ type: 'CNAME' })
  await assert.rejects(f.manager.ensureDomain(name, owner), /同名/)
  assert.equal(f.writes.length, 0)
  f.dns.length = 0
  f.ready = false
  assert.equal(await f.manager.ensureDomain(name, owner), false)
  f.ready = true
  assert.equal(await f.manager.ready(name, 'manual/other'), false)
  assert.equal(await f.manager.ready(name, owner), true)
  assert.equal(f.writes.length, 1)
})

test('failed HTTPS retains a retryable binding; only abandoned reservations expire after 24h', async t => {
  const f = fixture(t)
  f.ready = false
  assert.equal(await f.manager.ensureDomain(host, '42/4'), false)
  f.now += 23 * hour
  await f.manager.reconcile()
  f.ready = true
  await f.manager.ensureDomain(host, '42/4')
  assert.equal(f.writes.length, 1)
  f.now += 25 * hour
  await f.manager.reconcile()
  assert.deepEqual(f.writes, ['PUT ' + host, 'DELETE ' + host])
})

test('40-character Worker binding IDs support reuse and reclamation without relaxing zone IDs', async t => {
  const f = fixture(t)
  f.idLength = 40
  await f.manager.ensureDomain(host, '42/4')
  await f.manager.ensureDomain(host, '42/4')
  assert.equal(f.domains[0].id.length, 40)
  f.now += 25 * hour
  await f.manager.reconcile()
  assert.deepEqual(f.writes, ['PUT ' + host, 'DELETE ' + host])
  assert.throws(() => domainManager(f.root, { ...cfg, zone: 'a'.repeat(40) }), /配置无效/)
  f.idLength = 39
  await assert.rejects(f.manager.ensureDomain(host, '42/4'), /无法核实/)
})

test('scheduled cleanup respects offline sites, deleted sites, PR expiry, and changed ownership', async t => {
  const f = fixture(t)
  const { ensureDomain, reconcile } = f.manager
  await ensureDomain(host, '42/4')
  await ensureDomain(manual, 'manual/demos.web')
  f.db.prepare("INSERT INTO preview_records VALUES ('42','4','',?)").run(JSON.stringify({
    previewHost: host, expiresAt: new Date(f.now + 2 * hour).toISOString(), unpublishedAt: 'closed',
  }))
  f.db.prepare("INSERT INTO manual_sites VALUES ('demos.web',?,NULL)").run(JSON.stringify({host:manual, unpublishedAt:'paused'}))
  f.now += hour
  await reconcile()
  assert.equal(f.writes.length, 2)
  f.now += hour
  await reconcile()
  assert.equal(f.writes.at(-1), 'DELETE ' + host)
  f.db.prepare('UPDATE manual_sites SET record=?').run(JSON.stringify({host:manual, deletedAt:'deleted'}))
  f.domains[0].service = 'other'
  await reconcile()
  assert.equal(f.writes.length, 3)
  f.domains[0].service = cfg.service
  await reconcile()
  assert.equal(f.writes.at(-1), 'DELETE ' + manual)
  await reconcile()
  assert.equal(f.writes.length, 4)
})

test('Worker forwards only read requests to the fixed origin, checks source IP and preserves 429', async t => {
  let ip = '192.0.2.11'
  let calls = 0
  t.mock.method(globalThis, 'fetch', async (url, { headers, redirect }) => {
    calls++
    assert.equal(url.hostname, 'prbeacon-origin.example.test')
    assert.equal(redirect, 'manual')
    assert.equal(headers.get('X-Real-IP'), '192.0.2.11')
    assert.equal(headers.get('X-Prbeacon-Key'), env.ORIGIN_SECRET)
    assert.equal(headers.has('cookie') || headers.has('authorization'), false)
    if (url.pathname === '/') return new Response('', { status: 429, headers: { 'Retry-After': '100' } })
    return new Response(null, { status: 204, headers: { 'x-prbeacon-edge': 'preview', 'x-prbeacon-client-ip': ip,
      'x-prbeacon-host': headers.get('x-prbeacon-host') } })
  })
  const call = (name, method, path = '/') => worker.fetch(new Request('https://' + name + path, { method, headers: {
    'CF-Connecting-IP':'192.0.2.11', 'X-Real-IP':'192.0.2.33', Cookie:'test', Authorization:'test', 'X-Prbeacon-Key':'test',
  }}), env)
  assert.equal((await call(host,'PUT')).status,405)
  assert.equal((await call('upload.example.test','GET')).status,404)
  assert.equal(calls,0)
  assert.equal((await call('tdesign-playground.example.test','GET')).status,429)
  const limited = await call(host,'GET')
  assert.equal(limited.status,429)
  assert.equal(limited.headers.get('retry-after'),'100')
  const probe = () => call(manual,'HEAD','/.well-known/prbeacon-edge')
  assert.equal((await probe()).headers.get('x-prbeacon-worker'),manual)
  ip = '192.0.2.99'
  assert.equal((await probe()).status,502)
})

test('a failed deletion does not block the next site, and retries retain ownership checks', async t => {
  const f = fixture(t)
  await f.manager.ensureDomain(host, '42/4')
  await f.manager.ensureDomain(manual, 'manual/demos.web')
  f.now += 25 * hour
  await f.manager.refreshUsage()
  assert.equal(f.domains.length, 2)
  f.failDelete = host
  await assert.rejects(f.manager.reconcile(), /重试/)
  assert.deepEqual(f.domains.map(x => x.hostname), [host])
  f.failDelete = null
  const current = join(f.root, 'state/public/42/4/current')
  mkdirSync(current, { recursive: true })
  await f.manager.reconcile()
  assert.equal(f.domains.length, 1)
  rmSync(current, { recursive: true })
  await f.manager.reconcile()
  assert.equal(f.domains.length, 0)
})

test('private socket routes verified PRs and one-time manual grants to the same Worker', async t => {
  const { root } = configure(t)
  const domains = []
  let ready = true
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const path = new URL(url)
    if (path.hostname === 'api.github.com' && path.pathname === '/repositories/42') {
      return Response.json({ id: 42, full_name: 'org/repo', owner: { id: 17 },
        visibility: 'public', private: false, disabled: false })
    }
    if (path.pathname === '/.well-known/prbeacon-edge') {
      return new Response(null, { status: ready ? 204 : 503, headers: { 'cf-ray': 'fixture', 'x-prbeacon-worker': path.hostname } })
    }
    if (path.pathname.endsWith('/graphql')) return Response.json({ data: null })
    if (path.pathname.endsWith('/dns_records')) return Response.json({ success: true, result: [] })
    assert.equal(path.pathname, '/client/v4/accounts/' + cfg.account + '/workers/domains')
    if (options.method === 'GET') return Response.json({ success: true, result: domains })
    assert.equal(options.method, 'PUT')
    const item = { ...JSON.parse(options.body), id: String(domains.length + 1).repeat(32) }
    domains.push(item)
    return Response.json({ success: true, result: item })
  })
  const stop = serveRepositoryDomains(root)
  t.after(stop)
  const call = (path, fields = {}) => new Promise((resolve, reject) => {
    const client = httpRequest({ socketPath: join(root, 'state/domain-provisioning/provision.sock'),
      method: path === '/ready' ? 'HEAD' : 'POST', path, headers: { Host: 'localhost', ...fields } }, res => {
      res.resume()
      res.once('end', () => resolve(res.statusCode))
    })
    client.once('error', reject)
    client.end()
  })
  await createManualDomain(root, 'demos')
  const grant = grantManualDomain(root, 'demos.web', cfg.domain)
  const headers = { 'X-Prbeacon-Pr': '4', 'X-Prbeacon-Address': 'pr-4' }
  assert.equal(await call('/43/org/repo', headers), 403)
  assert.equal(await call('/42/org/repo', headers), 200)
  assert.equal(await call('/manual/' + grant.ticket), 204)
  assert.equal(await call('/manual/' + grant.ticket), 403)
  assert.deepEqual(domains.map(d => [d.hostname, d.service]), [[host, cfg.service], [manual, cfg.service]])
  ready = false
  assert.equal(await call('/42/org/repo', headers), 202)
  const single = grantManualDomain(root, 'landing', cfg.domain)
  assert.equal(await call('/manual/' + single.ticket), 202)
  const probe = { 'X-Prbeacon-Host': 'landing.example.test', 'X-Prbeacon-Owner': 'manual/landing' }
  assert.equal(await call('/ready', probe), 202)
  ready = true
  assert.equal(await call('/ready', probe), 204)
  assert.equal(await call('/ready', { ...probe, 'X-Prbeacon-Owner': '42/4' }), 202)
})

test('manual reuse requires confirmed removal and vacant DNS, stale deletions cannot remove a new release', async t => {
  const f = fixture(t)
  const owner = 'manual/demos.web'
  const site = { host: manual, slug: 'demos.web', release: 'old', deletedAt: 'deleted' }
  const { ensureDomain, releaseManual } = f.manager
  await ensureDomain(host, '42/4')
  await ensureDomain(manual, owner)
  f.db.prepare("INSERT INTO manual_sites VALUES ('demos.web',?,NULL)").run(JSON.stringify(site))
  f.failDelete = manual
  await assert.rejects(releaseManual(site))
  await assert.rejects(ensureDomain(manual, owner, { recycle: true }), /尚未回收/)
  f.failDelete = null
  assert.equal(await releaseManual(site), true)
  f.dns.push({ type: 'A' })
  await assert.rejects(ensureDomain(manual, owner, { recycle: true }), /同名/)
  f.dns = []
  await ensureDomain(manual, owner, { recycle: true })
  f.db.prepare('UPDATE manual_sites SET record=?').run(JSON.stringify({ host: manual, release: 'new' }))
  assert.equal(await releaseManual(site), false)
  assert.deepEqual(f.domains.map(d => d.hostname), [host, manual])
})

function certificateFixture(t, auto = true) {
  const endpoint = 'zones/' + cfg.zone + '/ssl/certificate_packs'
  const removed = []
  const pack = { type: 'advanced', status: 'active', id: '1'.repeat(32),
    hosts: [cfg.domain, manual, '*.' + manual] }
  const leaf = { id: '2'.repeat(32), zone_id: cfg.zone, status: 'active', hosts: pack.hosts }
  pack.certificates = [leaf]
  const packs = [{ type: 'universal', status: 'active', id: '3'.repeat(32), hosts: [cfg.domain],
    certificates: [{ ...leaf, id: '4'.repeat(32), hosts: [cfg.domain], expires_on: '2027-01-01' }] }]
  const certificateRequest = async (path, method) => {
    if (f.denied) throw new Error('403')
    if (path === endpoint + '/quota' && !method) return { advanced: { allocated: 100, used: 2 } }
    if (path === endpoint + '?status=all&deploy=production&per_page=50&page=1' && !method) return packs
    assert.equal(path, endpoint + '/' + pack.id)
    if (method === 'DELETE') {
      if (f.throttled) throw new Error('429')
      removed.push(path)
    }
    return f.changed || pack
  }
  const f = fixture(t, { certificateRequest, deleteCertificates: auto })
  f.cert = '22222222-2222-2222-2222-222222222222'
  const site = { host: manual, slug: 'demos.web', release: 'old', deletedAt: 'deleted' }
  f.bind = async () => {
    await f.manager.ensureDomain(manual, 'manual/demos.web')
    if (!packs.includes(pack)) packs.push(pack)
    f.db.prepare("INSERT INTO manual_sites VALUES ('demos.web',?,NULL)").run(JSON.stringify(site))
  }
  f.release = () => f.manager.releaseManual(site)
  return Object.assign(f, { removed, packs, pack, endpoint })
}

test('only a newly tracked isolated Worker pack is removed, 24 hours after successful detach across restart', async t => {
  const f = certificateFixture(t)
  await f.bind()
  f.failDelete = manual
  await assert.rejects(f.release())
  f.now += 25 * hour
  f.failDelete = null
  assert.equal(await f.release(), true)
  f.now += 24 * hour - 1
  await f.manager.reconcile()
  assert.deepEqual(f.removed, [])
  f.now++
  await f.restart().reconcile()
  await f.restart().reconcile()
  assert.deepEqual(f.removed, [f.endpoint + '/' + f.pack.id])
})

for (const reason of ['audit', 'prior', 'missing permission', 'rebound', 'shared SAN', 'universal missing',
  'child DNS', 'parent wildcard', 'other Worker', 'changed ID', 'rotated', 'pending job', 'ambiguous']) {
  test('preserve certificates: ' + reason, async t => {
    const f = certificateFixture(t, reason !== 'audit')
    if (reason === 'prior') f.packs.push(f.pack)
    if (reason === 'missing permission') f.denied = true
    await f.bind()
    if (reason === 'changed ID') f.domains[0].cert_id = '5'.repeat(32)
    assert.equal(await f.release(), true)
    if (reason === 'rebound') await f.manager.ensureDomain(manual, 'manual/demos.web', { recycle: true })
    if (reason === 'shared SAN') f.pack.hosts.push('other.example.test')
    if (reason === 'universal missing') f.packs.shift()
    if (reason === 'child DNS') f.dns.push({ name: 'nested.' + manual })
    if (reason === 'parent wildcard') f.dns.push({ name: '*.demos.example.test' })
    if (reason === 'other Worker') f.domains.push({ hostname: host, zone_id: cfg.zone, cert_id: f.pack.id })
    if (reason === 'rotated') f.changed = { ...f.pack, id: '6'.repeat(32) }
    if (reason === 'ambiguous') f.packs.push({ ...f.pack, id: '7'.repeat(32) })
    f.now += 24 * hour
    if (reason === 'pending job') {
      f.db.exec('CREATE TABLE deployment_jobs (host TEXT,phase TEXT,created INTEGER)')
      f.db.prepare("INSERT INTO deployment_jobs VALUES (?,'waiting',?)").run(manual, f.now / 1000)
    }
    await f.manager.reconcile()
    assert.deepEqual(f.removed, [])
  })
}

test('PR expiry uses the same grace period, provider errors defer deletion and unrelated sites survive', async t => {
  const f = certificateFixture(t)
  f.pack.hosts.splice(0, 3, host)
  await f.manager.ensureDomain(host, '42/4')
  f.packs.push(f.pack)
  f.db.prepare("INSERT INTO preview_records VALUES ('42','4','',?)").run(JSON.stringify({
    previewHost: host, unpublishedAt: 'expired', unpublishedReason: 'expired',
  }))
  f.cert = '9'.repeat(32)
  await f.manager.ensureDomain(manual, 'manual/demos.web')
  f.db.prepare("INSERT INTO manual_sites VALUES ('demos.web',?,NULL)").run(JSON.stringify({ host: manual }))
  f.now += 2 * hour
  await f.manager.reconcile()
  assert.deepEqual(f.writes, ['PUT ' + host, 'PUT ' + manual, 'DELETE ' + host])
  f.now += 24 * hour
  f.throttled = true
  await assert.rejects(f.manager.reconcile(), /429/)
  assert.deepEqual(f.removed, [])
  f.throttled = false
  f.now += hour
  await f.restart().reconcile()
  assert.deepEqual(f.removed, [f.endpoint + '/' + f.pack.id])
  assert.deepEqual(f.domains.map(d => d.hostname), [manual])
})

test('read-only inventory joins Worker cert UUIDs, keeps untracked packs and cannot detach domains', async t => {
  const f = certificateFixture(t, false)
  await f.bind()
  f.now += 25 * hour
  const audit = await f.manager.auditCertificates()
  assert.deepEqual(audit.quota, { allocated: 100, used: 2 })
  assert.deepEqual(audit.packs[1].workers, [{ host: manual, service: cfg.service }])
  assert.deepEqual(audit.candidates, [])
  assert.deepEqual(f.writes, ['PUT ' + manual])
  await f.release()
  f.now += 24 * hour
  assert.deepEqual((await f.manager.auditCertificates()).candidates, [manual])
  assert.deepEqual(f.removed, [])
  await assert.rejects(certificateFixture(t).manager.auditCertificates(), /audit/)
})

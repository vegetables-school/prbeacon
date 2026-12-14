import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import { ensureTunnelWildcard, ensureWildcard, serveRepositoryDomains, verifyProvisionRepository } from '../bin/cloudflare-domains.mjs'

test('host provisioning independently verifies public repository identity and ownership', async () => {
  const allowed = [{ name: 'Example/Demo', repository_id: 42, owner_id: 17 }]
  const repository = { id: 42, full_name: 'Example/Demo', owner: { id: 17 },
    visibility: 'public', private: false, disabled: false }
  function fixture(result) {
    return async (url, options) => {
      assert.equal(url, 'https://api.github.com/repositories/42')
      assert.equal(options.headers.Authorization, 'Bearer read-only-fixture')
      assert.equal(options.redirect, 'error')
      return result
    }
  }
  const verify = (result) => verifyProvisionRepository('42', 'example/demo', allowed, 'read-only-fixture', fixture(result))
  assert.equal(await verify(Response.json(repository)), true)
  for (const unauthorized of [
    { id: 43 }, { full_name: 'example/another' }, { owner: { id: 18 } },
    { private: true }, { visibility: 'internal' }, { disabled: true },
  ]) {
    assert.equal(await verify(Response.json({ ...repository, ...unauthorized })), false)
  }
  assert.equal(await verify(new Response(null, { status: 404 })), false)
  await assert.rejects(verify(new Response(null, { status: 429 })), /HTTP 429/)
})

test('domain socket rejects an out-of-scope repository before creating a namespace or calling Cloudflare', async (t) => {
  const root = mkdtempSync('/tmp/prbeacon-domain-')
  const local = join(root, '.local')
  const config = join(local, 'configurations', 'config-Test')
  mkdirSync(config, { recursive: true })
  writeFileSync(join(local, 'active-config'), 'config-Test')
  writeFileSync(join(local, 'cloudflare-domains.json'), JSON.stringify({ root: 'example.test' }))
  writeFileSync(join(config, '.env'), 'PREVIEW_BASE_DOMAIN=preview.example.test\n', { mode: 0o600 })
  writeFileSync(join(config, 'repositories.json'), JSON.stringify([{ name: 'example/demo', repository_id: 43, owner_id: 17 }]), { mode: 0o600 })
  let checks = 0
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(url, 'https://api.github.com/repositories/42')
    checks++
    return Response.json({ id: 42, full_name: 'another/demo', owner: { id: 18 },
      visibility: 'public', private: false, disabled: false })
  })
  const stop = serveRepositoryDomains(root)
  t.after(() => {
    stop()
    rmSync(root, { recursive: true, force: true })
  })
  const socketPath = join(root, 'state', 'domain-provisioning', 'provision.sock')
  const call = (headers) => new Promise((resolve, reject) => {
    const client = request({ socketPath, path: '/42/another/demo', method: 'POST', headers }, (response) => {
      response.resume()
      response.on('end', () => resolve(response.statusCode))
    })
    client.on('error', reject)
    client.end()
  })
  assert.equal(await call({ Host: 'localhost' }), 403)
  assert.equal(await call({ Host: 'example.test' }), 400)
  assert.equal(checks, 0)
  assert.equal(existsSync(join(local, 'repository-domains')), false)
})

test('Cloudflare creates a DNS-only wildcard, reuses an exact record and leaves conflicts intact', async () => {
  const host = '*.owner-repo.example.test'
  const content = '192.0.2.24'
  const record = { type: 'A', name: host, content, proxied: false, ttl: 60 }
  const calls = []
  let existing = []
  const api = async (path, body) => {
    if (body) calls.push(body)
    else assert.equal(new URLSearchParams(path.split('?')[1]).get('name'), host)
    return existing
  }
  const { name, ...target } = record
  await ensureWildcard(api, 'zone', name, target)
  assert.deepEqual(calls, [record])
  existing = [record]
  await ensureWildcard(api, 'zone', name, target)
  for (const conflicting of [{ ...record, content: '192.0.2.25' }, { ...record, proxied: true }, { ...record, type: 'CNAME' }]) {
    existing = [conflicting]
    await assert.rejects(ensureWildcard(api, 'zone', name, target), /记录冲突/)
  }
  assert.equal(calls.length, 1)
})

test('a pre-issued certificate permits creation of an exact proxied Tunnel wildcard', async () => {
  const target = '12345678-1234-1234-1234-123456789abc.cfargotunnel.com'
  const name = '*.owner-repo.example.test'
  const records = []
  const api = async (path, body) => {
    if (path.includes('dns_records?')) return records
    if (path.includes('certificate_packs?')) return [{ hosts: [name], status: 'active' }]
    assert.equal(path, 'zones/zone/dns_records')
    assert.deepEqual(body, { name, type: 'CNAME', content: target, proxied: true, ttl: 1 })
    records.push(body)
    return body
  }
  await ensureTunnelWildcard(api, 'zone', name, target)
  assert.equal(records.length, 1)
})

test('an existing Tunnel wildcard needs public TLS and no certificate API permission', async () => {
  const target = '12345678-1234-1234-1234-123456789abc.cfargotunnel.com'
  const name = '*.owner-repo.example.test'
  let record = { name, type: 'CNAME', content: target, proxied: true }
  const api = async (path, body) => {
    assert.equal(body, undefined)
    assert.match(path, /^zones\/zone\/dns_records\?/)
    return [record]
  }
  let probes = 0
  const verify = (status, headers = {}) => ensureTunnelWildcard(api, 'zone', name, target, { fetch: async (url, options) => {
    assert.equal(url, 'https://prbeacon-edge-check.owner-repo.example.test/.well-known/prbeacon-edge')
    assert.equal(options.method, 'HEAD')
    assert.equal(options.redirect, 'manual')
    probes++
    return new Response(null, { status, headers })
  } })
  await verify(204, { 'cf-ray': 'edge-fixture', 'x-prbeacon-edge': 'preview' })
  await assert.rejects(verify(404, { 'cf-ray': 'edge-fixture' }), /公网 HTTPS 尚未就绪/)
  await assert.rejects(verify(502, { 'cf-ray': 'edge-fixture' }), /公网 HTTPS 尚未就绪/)
  await assert.rejects(verify(200), /公网 HTTPS 尚未就绪/)
  record = { name, type: 'A', content: '192.0.2.24', proxied: false }
  await assert.rejects(verify(200), /记录冲突/)
  assert.equal(probes, 4)
})

test('missing edge certificates do not trigger an order or create DNS', async () => {
  const name = '*.owner-repo.example.test'
  const target = '12345678-1234-1234-1234-123456789abc.cfargotunnel.com'
  const calls = []
  const api = async (path, body) => {
    assert.equal(body, undefined)
    calls.push(path)
    return []
  }
  await assert.rejects(ensureTunnelWildcard(api, 'zone', name, target), /先在 Cloudflare 配置/)
  assert.equal(calls.length, 2)
})

test('a pending edge certificate is reused and leaves DNS untouched on timeout', async () => {
  const name = '*.owner-repo.example.test'
  const target = '12345678-1234-1234-1234-123456789abc.cfargotunnel.com'
  const pending = { hosts: [name], id: 'a'.repeat(32), status: 'pending_validation' }
  const api = async (path, body) => {
    assert.equal(body, undefined)
    return path.includes('dns_records?') ? [] : [pending]
  }
  await assert.rejects(ensureTunnelWildcard(api, 'zone', name, target, { attempts: 0 }), /尚未生效/)
})

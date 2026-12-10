import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ensureTunnelWildcard, ensureWildcard } from '../bin/cloudflare-domains.mjs'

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

test('two Tunnel repositories order independently, wait for edge TLS and only write proxied CNAMEs', async () => {
  const target = '12345678-1234-1234-1234-123456789abc.cfargotunnel.com'
  const records = new Map()
  const certificates = new Map()
  const events = []
  const api = async (path, body) => {
    if (path.includes('dns_records?')) {
      const name = new URLSearchParams(path.split('?')[1]).get('name')
      return records.has(name) ? [records.get(name)] : []
    }
    if (path.endsWith('dns_records')) {
      const certificate = [...certificates.values()].find(({ hosts }) => hosts.includes(body.name))
      assert.equal(certificate.status, 'active')
      assert.deepEqual(body, { name: body.name, type: 'CNAME', content: target, proxied: true, ttl: 1 })
      records.set(body.name, body)
      return body
    }
    if (path.includes('certificate_packs?')) return [...certificates.values()]
    if (path.endsWith('/order')) {
      assert.equal(body.validation_method, 'txt')
      const id = String(certificates.size).padStart(32, '0')
      const certificate = { id, hosts: body.hosts, status: 'pending_validation' }
      events.push(body.hosts[0])
      certificates.set(id, certificate)
      return certificate
    }
    const id = path.split('/').at(-1)
    const certificate = { ...certificates.get(id), status: 'active' }
    certificates.set(id, certificate)
    return certificate
  }
  const first = '*.owner-first.example.test'
  const second = '*.owner-second.example.test'
  const options = { wait: async () => assert.equal(records.size, 0) }
  await Promise.all([ensureTunnelWildcard(api, 'zone', first, target, options),
    ensureTunnelWildcard(api, 'zone', second, target, options)])
  await ensureTunnelWildcard(api, 'zone', first, target)
  assert.deepEqual(events.sort(), [first, second].sort())
  assert.equal(records.size, 2)
  records.set(first, { type: 'A', name: first, content: '192.0.2.24', proxied: false })
  await assert.rejects(ensureTunnelWildcard(api, 'zone', first, target), /记录冲突/)
  assert.equal(records.get(first).type, 'A')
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

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { delimiter, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { writePanelConfig } from '../bin/config.mjs'
import { readRepositories } from '../bin/repositories.mjs'
import { manualArguments, manualSiteCommand, maxManualUpload } from '../bin/admin-manual-sites.mjs'
import { createManualDomain, listManualDomains } from '../bin/cloudflare-domains.mjs'

const fields = { slug: 'team.demo', domain: 'example.test', actor: 'admin@example.test', expected: '', length: 100, create: true }
test('manual deployment commands validate identifiers, sizes and administrator metadata without shell interpolation', () => {
  assert.deepEqual(manualArguments('list').slice(-1), ['list'])
  assert.ok(manualArguments('deploy', fields).includes('--create'))
  for (const changes of [{ slug: '../123' }, { slug: 'hello;id' }, { expected: '../current' }, { length: maxManualUpload + 1 }, { actor: 'a\nb' }, { domain: '' }]) {
    assert.throws(() => manualArguments('deploy', { ...fields, ...changes }), RangeError)
  }
  assert.throws(() => manualArguments('shell', fields), RangeError)
})

test('an explicit empty repository list is persisted and means no CI repositories', (t) => {
  const root = mkdtempSync('/tmp/prbeacon-manual-only-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writePanelConfig(root, { PREVIEW_BASE_DOMAIN: 'preview.example.test' }, [])
  assert.deepEqual(readRepositories(root), [])
})

test('manual domain groups require verified HTTPS and reserve the shared repository namespace', async (t) => {
  const root = mkdtempSync('/tmp/prbeacon-domain-groups-')
  const config = join(root, '.local/configurations/config-test')
  const registry = join(root, '.local/repository-domains/example.test')
  mkdirSync(config, { recursive: true })
  mkdirSync(registry, { recursive: true })
  writeFileSync(join(root, '.local/active-config'), 'config-test')
  writeFileSync(join(config, '.env'), 'PREVIEW_BASE_DOMAIN=preview.example.test\n', { mode: 0o600 })
  writeFileSync(join(root, '.local/cloudflare-domains.json'), JSON.stringify({ root: 'example.test', zoneId: 'a'.repeat(32) }))
  writeFileSync(join(root, '.local/cloudflare.ini'), 'dns_cloudflare_api_token = ' + 'fixture'.repeat(6), { mode: 0o600 })
  const previous = process.env.PRBEACON_PREVIEW_TUNNEL_ID
  process.env.PRBEACON_PREVIEW_TUNNEL_ID = '00000000-0000-4000-8000-000000000001'
  t.after(() => {
    if (previous === undefined) delete process.env.PRBEACON_PREVIEW_TUNNEL_ID
    else process.env.PRBEACON_PREVIEW_TUNNEL_ID = previous
    rmSync(root, { recursive: true, force: true })
  })
  const writes = []
  const options = {
    request: async (path, body) => {
      if (body) { writes.push(body); return body }
      if (path.includes('/dns_records?')) return []
      if (path.includes('/ssl/certificate_packs?')) return [{ status: 'active', hosts: ['*.team.example.test'] }]
      throw new Error('Unexpected API request')
    },
    fetch: async () => new Response(null, { status: 204, headers: { 'cf-ray': 'fixture', 'x-prbeacon-edge': 'preview' } }),
  }
  assert.deepEqual(listManualDomains(root).domains, [])
  assert.deepEqual(await createManualDomain(root, 'team', options), { label: 'team', domain: 'team.example.test' })
  assert.equal(writes.length, 1)
  assert.equal(writes[0].name, '*.team.example.test')
  assert.equal(listManualDomains(root).domains.length, 1)
  await assert.rejects(createManualDomain(root, 'team', options), /占用/)
  writeFileSync(join(registry, '123'), 'repository')
  await assert.rejects(createManualDomain(root, 'repository', options), /占用/)
  for (const invalid of ['admin', '../escape', 'a.b', '-demo', 'a'.repeat(33)]) {
    await assert.rejects(createManualDomain(root, invalid, options), /二级域名/)
  }
  await assert.rejects(createManualDomain(root, 'no-cert', options), /边缘证书/)
  await assert.rejects(createManualDomain(root, 'conflict', { ...options,
    request: async () => [{ name: '*.conflict.example.test', type: 'A', content: '192.0.2.1' }],
  }), /冲突/)
  await assert.rejects(createManualDomain(root, 'offline', { ...options,
    request: async (path, body) => body || (path.includes('/dns_records?') ? [] : [{ status: 'active', hosts: ['*.offline.example.test'] }]),
    fetch: async () => new Response(null, { status: 502 }),
  }), /HTTPS 尚未就绪/)
  assert.deepEqual(listManualDomains(root).domains.map(({ label }) => label), ['team'])
  assert.equal(writes.length, 1, 'invalid, conflicting and certificate-less groups never overwrite DNS')
  // Exercise the same Certbot path as repository provisioning, without
  // changing DNS, touching a host certificate or starting a real ACME order.
  const env = { ...process.env }
  t.after(() => {
    for (const key of ['PRBEACON_ROOTLESS', 'PRBEACON_ALLOW_DIRECT_ORIGIN', 'PR_PREVIEW_PUBLIC_IPV4']) {
      if (env[key] === undefined) delete process.env[key]
      else process.env[key] = env[key]
    }
  })
  delete process.env.PRBEACON_PREVIEW_TUNNEL_ID
  process.env.PRBEACON_ALLOW_DIRECT_ORIGIN = '1'
  process.env.PRBEACON_ROOTLESS = '1'
  await assert.rejects(createManualDomain(root, 'docs', options), /Tunnel/)
  process.env.PRBEACON_ROOTLESS = '0'
  process.env.PR_PREVIEW_PUBLIC_IPV4 = '192.0.2.55'
  assert.equal(listManualDomains(root).mode, 'direct')
  await assert.rejects(createManualDomain(root, 'docs', options), /条款/)
  await assert.rejects(createManualDomain(root, 'docs', { ...options, terms: 'yes' }), /邮箱/)
  assert.equal(writes.length, 1)
  const orders = []
  const installed = []
  const direct = {
    email: 'admin@example.test', terms: 'yes',
    request: async (path, body) => {
      if (body) return writes.push(body)
      assert.match(path, /dns_records/)
      return writes.slice(1)
    },
    exec: async (cmd, args) => {
      orders.push([cmd, ...args])
      if (orders.length === 1) throw new Error('ACME unavailable')
    },
    install: (...args) => installed.push(args.slice(2)),
    fetch: async () => new Response(null, { status: 204, headers: { 'x-prbeacon-edge': 'preview' } }),
  }
  await assert.rejects(createManualDomain(root, 'docs', direct), /签发未完成/)
  assert.equal(installed.length, 0)
  assert.equal(listManualDomains(root).domains.length, 1)
  await createManualDomain(root, 'docs', direct)
  assert.equal(writes.length, 2)
  assert.deepEqual(writes[1], { type: 'A', content: '192.0.2.55', proxied: false, ttl: 60, name: '*.docs.example.test' })
  assert.equal(orders[1][0], 'certbot')
  assert.ok(orders[1].includes('--keep-until-expiring'))
  assert.deepEqual(orders[1].slice(-2), ['-d', '*.docs.example.test'])
  assert.deepEqual(installed, [['docs.example.test', '/etc/letsencrypt/live/prbeacon-repo-docs.example.test']])
  assert.equal(listManualDomains(root).domains.length, 2)
})

test('admin streaming bridge runs the real Python publisher and preserves fixed addresses and deletion records', async (t) => {
  const root = mkdtempSync('/tmp/prbeacon-manual-bridge-')
  const bin = join(root, 'bin')
  const configuration = join(root, '.local/configurations/config-test')
  const incoming = join(root, 'state/public-incoming')
  const published = join(root, 'state/public')
  for (const directory of [bin, configuration, incoming, published]) mkdirSync(directory, { recursive: true })
  writeFileSync(join(root, '.local/active-config'), 'config-test')
  writeFileSync(join(configuration, '.env'), 'PREVIEW_BASE_DOMAIN=preview.example.test\n', { mode: 0o600 })
  const registry = join(root, '.local/repository-domains/example.test')
  mkdirSync(registry, { recursive: true })
  writeFileSync(join(registry, 'manual-team'), 'team')
  const python = process.env.PRBEACON_TEST_PYTHON || 'python3'
  const previousPath = process.env.PATH
  const previousPythonPath = process.env.PYTHONPATH
  process.env.PATH = bin + ':' + previousPath
  process.env.PYTHONPATH = [resolve('.'), previousPythonPath].filter(Boolean).join(delimiter)
  t.after(() => {
    process.env.PATH = previousPath
    if (previousPythonPath === undefined) delete process.env.PYTHONPATH
    else process.env.PYTHONPATH = previousPythonPath
    rmSync(root, { recursive: true, force: true })
  })
  // Transport fixture only: accept the exact private Compose command and execute
  // its Python module against isolated local directories. No alternate server auth.
  writeFileSync(join(bin, 'docker'), `#!/usr/bin/env node
import {spawnSync} from 'node:child_process'; import {readFileSync} from 'node:fs';
const args=process.argv.slice(process.argv.indexOf('exec')+1);
const expected=['-T','publisher','python3','-m','preview.manual','/srv/preview/incoming','/srv/preview/published'];
if(JSON.stringify(args.slice(0,7))!==JSON.stringify(expected))process.exit(2);
const result=spawnSync(${JSON.stringify(python)}, ['-m','preview.manual',${JSON.stringify(incoming)},${JSON.stringify(published)},...args.slice(7)], {input:readFileSync(0),env:{...process.env,PREVIEW_BASE_DOMAIN:'preview.example.test'}});
process.stdout.write(result.stdout||'');process.stderr.write(result.stderr||'');process.exit(result.status??1);
`, { mode: 0o755 })
  const zip = spawnSync(python, ['-c', 'import io,sys,zipfile; b=io.BytesIO(); z=zipfile.ZipFile(b,"w"); z.writestr("index.html","<h1>Bridge</h1>"); z.close(); sys.stdout.buffer.write(b.getvalue())'])
  assert.equal(zip.status, 0)
  const archive = zip.stdout
  const site = await manualSiteCommand(root, 'deploy', { ...fields, length: archive.length }, Readable.from([archive]))
  assert.equal(site.url, 'https://demo.team.example.test/')
  assert.equal(site.source, 'admin-manual')
  assert.equal((await manualSiteCommand(root, 'list'))[0].release, site.release)
  await assert.rejects(manualSiteCommand(root, 'deploy', { ...fields, length: archive.length }, Readable.from([archive])), /占用/)
  const changed = { ...fields, expected: site.release, create: false, length: archive.length }
  assert.equal((await manualSiteCommand(root, 'deploy', changed, Readable.from([archive]))).release, site.release)
  await assert.rejects(manualSiteCommand(root, 'deploy', { ...changed, length: 3 }, Readable.from([Buffer.from('zip')])), /站点操作失败/)
  assert.equal((await manualSiteCommand(root, 'list'))[0].release, site.release)
  assert.equal((await manualSiteCommand(root, 'unpublish', changed)).status, 'offline')
  assert.equal((await manualSiteCommand(root, 'reopen', changed)).url, site.url)
  await manualSiteCommand(root, 'delete', changed)
  assert.deepEqual(await manualSiteCommand(root, 'list'), [])
  assert.equal((await manualSiteCommand(root, 'deleted'))[0].digest, site.digest)
})

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { panelConfig, readEnv } from '../bin/config.mjs'
import { saveRenewalAccount } from '../bin/renewal.mjs'
import { configureDns, dnsPlan, verifyPublicDns } from '../bin/managed-dns.mjs'
import { resolveRepositories } from '../bin/repositories.mjs'
import { activeConfig, runDeployment } from '../bin/deployment.mjs'

const docker = String.raw`#!/usr/bin/env node
const { execFileSync } = require('node:child_process')
const { appendFileSync, mkdirSync, readFileSync } = require('node:fs')
const { join } = require('node:path')
const { parseEnv } = require('node:util')
const [command, ...args] = process.argv.slice(2)
const trace = (value) => appendFileSync(process.env.TEST_TRACE, value + '\n')
if (command === 'run') {
  if (!args.includes('goacme/lego:v5.9.0') || !args.includes('TENCENTCLOUD_SECRET_KEY') ||
      process.env.TENCENTCLOUD_SECRET_KEY !== 'fixture-dns-secret' || args.includes('fixture-dns-secret')) process.exit(52)
  const folder = args.find((arg) => arg.endsWith(',target=/certificates')).split(',')[1].slice(7)
  const names = args.flatMap((arg, index) => arg === '--domains' ? [args[index + 1]] : [])
  const certs = join(folder, 'certificates')
  mkdirSync(certs, { recursive: true })
  execFileSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '90', '-subj', '/CN=fixture',
    '-addext', 'subjectAltName=' + names.map((name) => 'DNS:' + name).join(','),
    '-out', join(certs, names[0] + '.crt'), '-keyout', join(certs, names[0] + '.key')], { stdio: 'ignore' })
  trace('lego:' + names.join(','))
  process.exit(0)
}
const envFile = args[args.indexOf('--env-file') + 1]
const env = parseEnv(readFileSync(envFile, 'utf8'))
if (envFile !== join(process.env.PREVIEW_CONFIG_DIR, '.env')) process.exit(53)
switch (args[4]) {
  case 'config':
    console.log(JSON.stringify({ services: { caddy: { environment: env }, publisher: { user: process.getuid() + ':' + process.getgid() } } }))
    break
  case 'up':
    if (!args.includes('--wait')) process.exit(54)
    trace('start:' + env.FIXTURE_HEALTH)
    if (env.FIXTURE_HEALTH === 'broken') process.exit(1)
    break
  case 'ps':
    break
  case 'down':
    trace('down')
    break
  default:
    process.exit(55)
}
`

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'preview-deployment-'))
  const bin = join(root, 'bin')
  const trace = join(root, 'trace')
  const saved = { PATH: process.env.PATH, TEST_TRACE: process.env.TEST_TRACE }
  t.after(() => {
    process.env.PATH = saved.PATH
    if (saved.TEST_TRACE === undefined) delete process.env.TEST_TRACE
    else process.env.TEST_TRACE = saved.TEST_TRACE
    rmSync(root, { recursive: true, force: true })
  })
  mkdirSync(bin)
  mkdirSync(join(root, 'tls'))
  mkdirSync(join(root, '.local'))
  const incoming = join(root, 'state', 'public-incoming')
  const published = join(root, 'state', 'public')
  mkdirSync(incoming, { recursive: true })
  mkdirSync(published)
  writeFileSync(join(bin, 'docker'), docker, { mode: 0o755 })
  writeFileSync(join(bin, 'flock'), '#!/bin/sh\nif [ "$1" = -w ]; then shift 2; else shift; fi\nif [ "$1" = -E ]; then shift 2; fi\nshift\nexec "$@"\n', { mode: 0o755 })
  process.env.PATH = `${bin}:${process.env.PATH}`
  process.env.TEST_TRACE = trace
  writeFileSync(trace, '')
  writeFileSync(join(root, 'repositories.json'), JSON.stringify([{ name: 'example/demo', repository_id: 42, owner_id: 123 }]))
  const draft = (viewer) => writeFileSync(join(root, '.env'), [
    'PREVIEW_BASE_DOMAIN=preview.example.test',
    'PREVIEW_UPLOAD_DOMAIN=upload.example.test',
    `FIXTURE_HEALTH=${viewer}`,
  ].join('\n'), { mode: 0o600 })
  const cert = (names) => {
    execFileSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '2', '-subj', '/CN=fixture',
      '-addext', `subjectAltName=${names.map((name) => `DNS:${name}`).join(',')}`,
      '-out', join(root, 'tls', 'fullchain.pem'), '-keyout', join(root, 'tls', 'privkey.pem')], { stdio: 'ignore' })
    chmodSync(join(root, 'tls', 'privkey.pem'), 0o600)
  }
  draft('healthy')
  cert(['upload.example.test', '*.preview.example.test'])
  return { root, draft, cert, trace: () => readFileSync(trace, 'utf8').trim().split('\n') }
}

test('health failure restores the active snapshot and restart ignores the failed draft', (t) => {
  const setup = fixture(t)
  assert.match(runDeployment(setup.root, 'apply'), /健康检查通过/)
  const previous = activeConfig(setup.root)
  setup.draft('broken')
  assert.throws(() => runDeployment(setup.root, 'apply'), /已恢复上一份健康配置/)
  assert.equal(activeConfig(setup.root), previous)
  runDeployment(setup.root, 'restart')
  assert.deepEqual(setup.trace(), ['start:healthy', 'start:broken', 'start:healthy', 'start:healthy'])
})

test('incomplete first deployment stops only the candidate and keeps uploaded data', (t) => {
  const setup = fixture(t)
  const content = join(setup.root, 'state', 'public', 'keep')
  writeFileSync(content, 'preview')
  setup.draft('broken')
  assert.throws(() => runDeployment(setup.root, 'apply'), /已停止本次启动的容器/)
  assert.equal(activeConfig(setup.root), undefined)
  assert.equal(readFileSync(content, 'utf8'), 'preview')
  assert.deepEqual(setup.trace(), ['start:broken', 'down'])
})

test('certificate mismatch fails preflight and keeps the original active configuration', (t) => {
  const setup = fixture(t)
  runDeployment(setup.root, 'apply')
  const previous = activeConfig(setup.root)
  setup.cert(['upload.example.test'])
  assert.throws(() => runDeployment(setup.root, 'apply'), /TLS certificate does not cover/)
  assert.equal(activeConfig(setup.root), previous)
  assert.deepEqual(setup.trace(), ['start:healthy'])
})

test('renewal uses the active config and a later apply preserves the renewed certificate', (t) => {
  const setup = fixture(t)
  const dns = join(setup.root, '.local', 'dns-renewal.json')
  writeFileSync(dns, JSON.stringify({
    provider: 'tencentcloud', email: 'admin@example.test',
    env: { TENCENTCLOUD_SECRET_ID: 'fixture-dns-id', TENCENTCLOUD_SECRET_KEY: 'fixture-dns-secret' },
  }), { mode: 0o600 })
  runDeployment(setup.root, 'apply')
  const oldChain = readFileSync(join(activeConfig(setup.root), 'tls/fullchain.pem'))
  setup.draft('unapplied')
  writeFileSync(dns, '{}') // An edited draft cannot alter the active DNS credentials.
  assert.match(runDeployment(setup.root, 'renew'), /证书已更新/)
  const renewedChain = readFileSync(join(activeConfig(setup.root), 'tls/fullchain.pem'))
  assert.notDeepEqual(renewedChain, oldChain)
  assert.match(readFileSync(join(activeConfig(setup.root), '.env'), 'utf8'), /FIXTURE_HEALTH=healthy/)
  assert.match(runDeployment(setup.root, 'renew'), /无需续期/)
  runDeployment(setup.root, 'apply')
  assert.deepEqual(readFileSync(join(activeConfig(setup.root), 'tls/fullchain.pem')), renewedChain)
  assert.deepEqual(setup.trace(), [
    'start:healthy', 'lego:upload.example.test,*.preview.example.test',
    'start:healthy', 'start:unapplied',
  ])
})


test('initial automatic DNS setup stores credentials privately and makes no runtime changes until apply', (t) => {
  const setup = fixture(t)
  saveRenewalAccount(setup.root, readEnv(setup.root), 'preview@example.test', {
    terms: 'yes',
    dnsKey: 'fixture-dns-id', dnsSecret: 'fixture-dns-secret',
  })
  assert.match(runDeployment(setup.root, 'prepare-certificate'), /证书已绑定/)
  assert.equal(activeConfig(setup.root), undefined)
  assert.deepEqual(setup.trace(), ['lego:upload.example.test,*.preview.example.test'])
  assert.equal(statSync(join(setup.root, '.local', 'dns-renewal.json')).mode & 0o777, 0o600)
  assert.equal(statSync(join(setup.root, 'tls', 'privkey.pem')).mode & 0o777, 0o600)
  assert.match(runDeployment(setup.root, 'apply'), /健康检查通过/)
})

test('public preview preserves its loopback port and does not store OAuth credentials', () => {
  const env = panelConfig({ OAUTH2_PROXY_CLIENT_SECRET: 'previous', PREVIEW_HTTPS_PUBLISH: '127.0.0.1:18443:8443' }, { previewDomain: 'example.test', clientSecret: 'ignored' })
  assert.equal(env.PREVIEW_UPLOAD_DOMAIN, 'upload.example.test')
  assert.equal(env.PREVIEW_BASE_DOMAIN, 'preview.example.test')
  assert.equal(env.PREVIEW_ROOT_DOMAIN, 'example.test')
  assert.equal(env.PREVIEW_PUBLIC_ROOT_DOMAIN, undefined)
  assert.equal(env.PREVIEW_HTTPS_PUBLISH, '127.0.0.1:18443:8443')
  assert.equal(env.OAUTH2_PROXY_CLIENT_SECRET, undefined)
})

test('requires the PR preview root even when a separate upload root is supplied', () => {
  assert.throws(() => panelConfig({}, { domain: 'upload-zone.test', previewDomain: ' ' }), /请填写 PR 预览根域名/)
})

test('repository registration pins public repository and owner IDs', async (t) => {
  const saved = { name: 'Example/demo', repository_id: 42, owner_id: 12 }
  const request = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://api.github.com/repos/example/another')
    assert.equal(options.headers.Authorization, undefined)
    return Response.json({ full_name: 'Example/another', id: 43, owner: { id: 12 },
      private: false, visibility: 'public', disabled: false })
  })
  assert.deepEqual(await resolveRepositories('Example/demo\nexample/another\nexample/demo', [saved]), [
    saved, { name: 'Example/another', repository_id: 43, owner_id: 12 },
  ])
  assert.equal(request.mock.callCount(), 1)
  await assert.rejects(resolveRepositories('example', [saved]), /owner\/repo/)
})

test('public deployment does not reconfigure a legacy private deployment in place', (t) => {
  const setup = fixture(t)
  writeFileSync(join(setup.root, 'projects.json'), '{"old":{}}')
  assert.throws(() => runDeployment(setup.root, 'apply'), /独立部署目录/)
  assert.deepEqual(setup.trace(), [''])
})

test('DNSPod preflights all hostnames before reusing or adding records', async (t) => {
  const setup = fixture(t)
  const plan = dnsPlan(setup.root, panelConfig({}, { previewDomain: 'example.test' }), '192.0.2.5')
  assert.deepEqual(plan.hosts, ['upload.example.test', '*.preview.example.test'])
  const good = { Name: 'upload', Type: 'A', Value: plan.ipv4, Status: 'ENABLE', LineId: '0' }
  const records = new Map([['upload', [good]], ['*.preview', [{ ...good, Name: '*.preview', Type: 'CNAME' }]]])
  const created = []
  const request = async (action, fields) => {
    if (action === 'DescribeRecordList') return { RecordList: records.get(fields.SubDomain) || [] }
    created.push(fields.SubDomain)
    records.set(fields.SubDomain, [{ ...good, Name: fields.SubDomain }])
    return {}
  }
  await assert.rejects(configureDns(plan, undefined, request), /DNS 记录冲突/)
  assert.deepEqual(created, [])
  records.delete('*.preview')
  await configureDns(plan, undefined, request)
  await configureDns(plan, undefined, request)
  assert.deepEqual(created, ['*.preview'])
})

test('DNS verification waits for both public resolvers and rejects mismatched records', async () => {
  const plan = { hosts: ['upload.example.net', '*.preview.example.net'], ipv4: '192.0.2.5' }
  const answer = { ipv4: [plan.ipv4], ipv6: [], aliases: [] }
  assert.deepEqual(await verifyPublicDns(plan, (name, server) =>
    name.startsWith('pr-0.') && server === '223.5.5.5' ? { ...answer, ipv4: [] } : answer,
  ), ['*.preview.example.net'])
  assert.deepEqual(await verifyPublicDns(plan, () => answer), [])
  await assert.rejects(verifyPublicDns(plan, () => ({ ...answer, ipv4: ['192.0.2.9'] })), /公网 DNS 指向冲突/)
  await assert.rejects(verifyPublicDns(plan, () => ({ ...answer, ipv6: ['2001:db8::1'] })), /公网 DNS 指向冲突/)
})

test('an unprepared domain cannot replace the active deployment even with a matching certificate', (t) => {
  const setup = fixture(t)
  runDeployment(setup.root, 'apply')
  const previous = activeConfig(setup.root)
  const env = panelConfig({}, { previewDomain: 'new.example.test' })
  writeFileSync(join(setup.root, '.env'), Object.entries(env).map(([key, value]) => key + '=' + value).join('\n'))
  setup.cert(['upload.new.example.test', '*.preview.new.example.test'])
  assert.throws(() => runDeployment(setup.root, 'apply'), /配置解析并绑定证书/)
  assert.equal(activeConfig(setup.root), previous)
  assert.deepEqual(setup.trace(), ['start:healthy'])
})

test('managed DNS splits upload and wildcard records across configured zones', async () => {
  const env = panelConfig({}, { domain: 'example.test', previewDomain: 'sandbox.test' })
  assert.equal(env.PREVIEW_UPLOAD_DOMAIN, 'upload.example.test')
  assert.equal(env.PREVIEW_BASE_DOMAIN, 'preview.sandbox.test')
  const plan = dnsPlan('/fixture', env, '192.0.2.4')
  assert.deepEqual(plan.hosts, ['upload.example.test', '*.preview.sandbox.test'])
  const requests = []
  await configureDns(plan, {}, async (action, fields) => {
    requests.push([action, fields.Domain, fields.SubDomain])
    return { RecordList: [] }
  })
  assert.deepEqual(requests, [
    ['DescribeRecordList', 'example.test', 'upload'],
    ['DescribeRecordList', 'sandbox.test', '*.preview'],
    ['CreateRecord', 'example.test', 'upload'],
    ['CreateRecord', 'sandbox.test', '*.preview'],
  ])
})


test('external renewal validates the complete certificate pair before touching the active snapshot', (t) => {
  const setup = fixture(t)
  runDeployment(setup.root, 'apply')
  const previous = activeConfig(setup.root)
  const chain = readFileSync(join(previous, 'tls/fullchain.pem'), 'utf8')
  const key = readFileSync(join(previous, 'tls/privkey.pem'), 'utf8')
  assert.throws(() => runDeployment(setup.root, 'sync-certificate', '{invalid'), /不是有效 JSON/)
  assert.throws(() => runDeployment(setup.root, 'sync-certificate', JSON.stringify({ chain })), /输入无效/)
  assert.throws(() => runDeployment(setup.root, 'sync-certificate', 'x'.repeat(128 * 1024 + 1)), /大小限制/)
  setup.cert(['upload.example.test'])
  assert.throws(() => runDeployment(setup.root, 'sync-certificate', JSON.stringify({
    chain: readFileSync(join(setup.root, 'tls/fullchain.pem'), 'utf8'), key,
  })))
  assert.equal(activeConfig(setup.root), previous)
  assert.equal(readFileSync(join(previous, 'tls/fullchain.pem'), 'utf8'), chain)
  assert.equal(readFileSync(join(previous, 'tls/privkey.pem'), 'utf8'), key)
  assert.deepEqual(setup.trace(), ['start:healthy'])
})

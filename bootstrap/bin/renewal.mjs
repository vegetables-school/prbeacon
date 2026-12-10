import { createHash, X509Certificate } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { certificateNames, installCertificate, readEnv, replaceFile, stat } from './config.mjs'
import { run } from './runtime.mjs'
import { configureDns, dnsPlan, verifyPublicDns } from './managed-dns.mjs'

const credentials = (root) => join(root, '.local', 'dns-renewal.json')
const ready = (root) => join(root, '.local', 'draft-dns-ready')
const snapshotCredentials = (config) => join(config, 'dns-renewal.json')
const renewalWindow = 30 * 24 * 60 * 60 * 1000
export function renewalEnabled(root) {
  return Boolean(stat(credentials(root)))
}

export function saveRenewalAccount(root, env, email, { terms, dnsKey, dnsSecret }, publicIpv4) {
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('请先在服务器设置证书联系邮箱。')
  const saved = stat(credentials(root)) ? JSON.parse(readFileSync(credentials(root), 'utf8')) : undefined
  if (saved?.provider !== 'tencentcloud' && terms !== 'yes') {
    throw new Error('请确认 Let’s Encrypt 服务条款。')
  }
  const key = dnsKey || saved?.env.TENCENTCLOUD_SECRET_ID
  const secret = dnsSecret || saved?.env.TENCENTCLOUD_SECRET_KEY
  if (Boolean(dnsKey) !== Boolean(dnsSecret) || ![key, secret].every((value) => value && /^[A-Za-z0-9_-]+$/.test(value))) {
    throw new Error('请一起提供腾讯云 Secret ID 和 Secret Key。')
  }
  const account = { provider: 'tencentcloud', email, env: { TENCENTCLOUD_SECRET_ID: key, TENCENTCLOUD_SECRET_KEY: secret } }
  if (env.PREVIEW_ROOT_DOMAIN) account.dns = dnsPlan(root, env, publicIpv4)
  replaceFile(credentials(root), JSON.stringify(account) + '\n', 0o600)
}

function obtainCertificate(root, config, env, account, force = false) {
  const names = certificateNames(config, env)
  if (account.provider !== 'tencentcloud') throw new Error('请重新保存腾讯云 DNSPod 凭据')
  const id = createHash('sha256').update(JSON.stringify([account.provider, account.email, names])).digest('hex')
  const storage = join(root, '.local', 'lego', id)
  mkdirSync(storage, { recursive: true, mode: 0o700 })
  run('flock', [
    '-w', '60', join(storage, 'acme.lock'), 'docker', 'run', '--rm', '--user', `${process.getuid()}:${process.getgid()}`,
    '--mount', `type=bind,source=${storage},target=/certificates`,
    ...Object.keys(account.env).flatMap((name) => ['--env', name]),
    'goacme/lego:v5.9.0', 'run', '--path', '/certificates', '--email', account.email,
    '--accept-tos', '--dns', account.provider, '--renew-days', '30', '--no-random-sleep',
    ...(force ? ['--renew-force'] : []),
    ...names.flatMap((name) => ['--domains', name]),
  ], root, true, account.env)
  const base = join(storage, 'certificates', names[0])
  return {
    chain: readFileSync(`${base}.crt`),
    key: readFileSync(`${base}.key`),
  }
}

function readAccount(file) {
  return stat(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined
}

const planKey = (plan) => JSON.stringify(plan)

function matchesDraft(root, env, plan) {
  return env.PREVIEW_ROOT_DOMAIN && planKey(plan) === planKey(dnsPlan(root, env, plan.ipv4))
}

export function hasVerifiedDraftDns(root, env) {
  const plan = readAccount(credentials(root))?.dns
  return Boolean(plan && matchesDraft(root, env, plan) && stat(ready(root)) &&
    readFileSync(ready(root), 'utf8') === planKey(plan))
}

export async function prepareDraftCertificate(root, scheduled = false) {
  if (!renewalEnabled(root)) return '等待配置自动证书。'
  const env = readEnv(root)
  const account = readAccount(credentials(root))
  if (account.dns) {
    if (!matchesDraft(root, env, account.dns)) return '草稿域名已变更，请重新配置解析并绑定证书。'
    if (scheduled && stat(ready(root)) && readFileSync(ready(root), 'utf8') === planKey(account.dns)) return ''
    await verifyPublicDns(account.dns)
    await configureDns(account.dns, account)
    const waiting = await verifyPublicDns(account.dns)
    if (waiting.length) return 'DNS 记录已配置，等待公网解析确认：' + waiting.join('、')
  } else if (env.PREVIEW_ROOT_DOMAIN) {
    return '请先点击配置解析并绑定证书。'
  } else if (scheduled) {
    return ''
  }
  const cert = obtainCertificate(root, root, env, account)
  installCertificate(root, env, cert.chain, cert.key)
  if (account.dns) {
    replaceFile(ready(root), planKey(account.dns), 0o600)
    return '公网 DNS 与证书验证通过。应用配置后切换域名。'
  }
  return '证书已绑定到当前草稿。应用配置后生效，生效后自动续期。'
}

export async function verifyDraftDns(config, ipv4) {
  const env = readEnv(config)
  if (!env.PREVIEW_ROOT_DOMAIN) return
  const account = readAccount(snapshotCredentials(config))
  if ((!account?.dns && !ipv4) || (account?.dns && !matchesDraft(config, env, account.dns))) {
    throw new Error('应用前请为当前草稿配置解析并绑定证书。')
  }
  const plan = account?.dns || dnsPlan(config, env, ipv4)
  const waiting = await verifyPublicDns(plan)
  if (waiting.length) throw new Error('尚未通过公网 DNS 验证：' + waiting.join('、'))
}

export function copyRenewalConfig(root, config, previous) {
  const source = previous ? snapshotCredentials(previous) : credentials(root)
  if (stat(source)) replaceFile(snapshotCredentials(config), readFileSync(source), 0o600)
}

export function renewCertificate(root, config, env, force = false) {
  if (!stat(snapshotCredentials(config))) return false
  const oldChain = readFileSync(join(config, 'tls/fullchain.pem'))
  if (!force && Date.parse(new X509Certificate(oldChain).validTo) - Date.now() > renewalWindow) return false
  const account = JSON.parse(readFileSync(snapshotCredentials(config), 'utf8'))
  const cert = obtainCertificate(root, config, env, account, force)
  const { chain, key } = cert
  if (oldChain.equals(chain)) return false
  if (Date.parse(new X509Certificate(chain).validTo) < Date.parse(new X509Certificate(oldChain).validTo)) {
    throw new Error('续签证书的到期时间早于当前证书，继续使用当前证书。')
  }
  installCertificate(config, env, chain, key)
  return true
}

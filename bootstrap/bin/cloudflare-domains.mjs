import { execFile } from 'node:child_process'
import { chmodSync, chownSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { isIPv4 } from 'node:net'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'

import { hostname, readEnv, replaceFile, stat, validateCertificate } from './config.mjs'
import { activeConfig, serviceCommand } from './deployment.mjs'

const exec = promisify(execFile)
const repositoryId = /^[1-9]\d{0,19}$/
const repositoryName = /^[a-z\d-]{1,39}\/[a-z\d_.-]{1,100}$/i
const zoneId = /^[a-f\d]{32}$/
const tokenPattern = /^[A-Za-z0-9_-]{20,256}$/
const tunnelIdPattern = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i
const credentials = (root) => process.env.PRBEACON_CLOUDFLARE_CREDENTIALS || join(root, '.local', 'cloudflare.ini')
const settings = (root) => join(root, '.local', 'cloudflare-domains.json')
const bundles = (root) => join(root, 'state', 'repository-tls')
const socketDir = (root) => join(root, 'state', 'domain-provisioning')
const enabled = (root) => join(socketDir(root), 'enabled')
const lineageRoot = '/etc/letsencrypt/live'

function tokenAt(root) {
  const info = stat(credentials(root))
  if (!info?.isFile() || (info.mode & 0o077)) return ''
  const entry = /^dns_cloudflare_api_token\s*=\s*([A-Za-z0-9_-]+)[ \t]*$/m
  return entry.exec(readFileSync(credentials(root), 'utf8'))?.[1] ?? ''
}

function savedSettings(root) {
  return stat(settings(root)) ? JSON.parse(readFileSync(settings(root), 'utf8')) : {}
}

export function cloudflareStatus(root) {
  const saved = savedSettings(root)
  return { tokenConfigured: Boolean(tokenAt(root)), enabled: Boolean(saved.root), root: saved.root ?? '',
    zoneId: saved.zoneId ?? '', tunnel: Boolean(process.env.PRBEACON_PREVIEW_TUNNEL_ID) }
}

function tunnelTarget(id = process.env.PRBEACON_PREVIEW_TUNNEL_ID) {
  if (!id) return null
  if (!tunnelIdPattern.test(id)) throw new Error('PRBEACON_PREVIEW_TUNNEL_ID 必须是 Cloudflare Tunnel 的 UUID。')
  return `${id.toLowerCase()}.cfargotunnel.com`
}

export async function saveCloudflare(root, { token = '', zone = '', terms }) {
  const config = activeConfig(root)
  if (!config) throw new Error('请先应用域名配置。')
  const domain = hostname(readEnv(config).PREVIEW_BASE_DOMAIN.replace(/^preview\./, ''))
  const saved = savedSettings(root)
  const tunnel = tunnelTarget()
  if (!tunnel && saved.root !== domain && terms !== 'yes') throw new Error('请确认 Let’s Encrypt 服务条款。')
  if (zone && !zoneId.test(zone)) throw new Error('Cloudflare Zone ID 应为 32 位小写十六进制字符。')
  if (token && !tokenPattern.test(token)) throw new Error('Cloudflare API Token 格式无效。')
  const existing = tokenAt(root)
  if (!token && !existing) throw new Error('请填写 Cloudflare API Token。')
  const request = (path) => cloudflareRequest(token || existing, path)
  const selected = zone || (saved.root === domain ? saved.zoneId : '')
  const zones = selected ? [await request('zones/' + selected)] :
    await request(`zones?name=${encodeURIComponent(domain)}`)
  const verified = zones.find(({ name }) => name === domain)?.id
  if (!zoneId.test(verified ?? '')) throw new Error('Token 无法访问预览域名所在的 Cloudflare 区域。')
  await request(`zones/${verified}/dns_records?per_page=5`)
  if (tunnel) await request(`zones/${verified}/ssl/certificate_packs?deploy=production&per_page=5`)
  mkdirSync(join(root, '.local'), { recursive: true, mode: 0o700 })
  if (token) replaceFile(credentials(root), `dns_cloudflare_api_token = ${token}\n`, 0o600)
  replaceFile(settings(root), JSON.stringify({ root: domain, zoneId: verified }), 0o600)
  replaceFile(enabled(root), domain, 0o644)
  restrictSocket(root)
}

async function cloudflareRequest(token, path, body) {
  const response = await fetch('https://api.cloudflare.com/client/v4/' + path, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body), signal: AbortSignal.timeout(8000),
  })
  const { success, result } = await response.json()
  if (!response.ok || !success) throw new Error(`Cloudflare API 请求失败（HTTP ${response.status}）`)
  return result
}

export async function ensureWildcard(request, zone, name, record, beforeWrite = async () => {}) {
  const path = `zones/${zone}/dns_records`
  const records = await request(`${path}?name=${encodeURIComponent(name)}&per_page=5`)
  if (records.length && (records.length !== 1 || records[0].name !== name || records[0].type !== record.type ||
      records[0].content !== record.content || records[0].proxied !== record.proxied)) {
    throw new Error('仓库通配 DNS 记录冲突，请在 Cloudflare 检查。')
  }
  await beforeWrite()
  if (!records.length) await request(path, { name, ...record })
}

const pendingCertificate = new Set(['initializing', 'pending_validation', 'pending_issuance', 'pending_deployment',
  'staging_deployment', 'staging_active', 'backup_issued', 'holding_deployment'])

export async function ensureEdgeCertificate(request, zone, name, { wait = delay, attempts = 16 } = {}) {
  const path = `zones/${zone}/ssl/certificate_packs`
  const deadline = Date.now() + 70_000
  let current
  let existing
  for (let page = 1; ; page++) {
    const certificates = await request(`${path}?status=all&deploy=production&per_page=50&page=${page}`)
    const matching = certificates.filter(({ hosts }) => hosts?.includes(name))
    if (matching.some(({ status }) => status === 'active')) return
    current ??= matching.find(({ status }) => pendingCertificate.has(status))
    existing ??= matching.find(({ status }) => status !== 'expired' && status !== 'deleted' && status !== 'inactive')
    if (certificates.length < 50) break
  }
  current ??= existing ?? await request(`${path}/order`, {
    type: 'advanced', hosts: [name], certificate_authority: 'google',
    validation_method: 'txt', validity_days: 90, cloudflare_branding: name.length > 64,
  })
  for (let attempt = 0; ; attempt++) {
    if (current.hosts?.includes(name) && current.status === 'active') return
    if (!pendingCertificate.has(current.status) || !zoneId.test(current.id ?? '') || attempt === attempts || Date.now() >= deadline) {
      throw new Error('Cloudflare 边缘证书尚未生效，请检查证书状态后重跑发布。')
    }
    await wait(4000)
    current = await request(`${path}/${current.id}`)
  }
}

export function ensureTunnelWildcard(request, zone, name, target, certificateOptions) {
  const record = { type: 'CNAME', content: target, proxied: true, ttl: 1 }
  return ensureWildcard(request, zone, name, record, () => ensureEdgeCertificate(request, zone, name, certificateOptions))
}

const reload = (root, config) => serviceCommand(root, config, ['exec', '-T', 'caddy', 'caddy', 'reload',
  '--address', 'unix//tmp/prbeacon-caddy.sock', '--config', '/etc/caddy/Caddyfile', '--force'])

function installBundle(root, config, name, directory) {
  const chain = readFileSync(join(directory, 'fullchain.pem'))
  const key = readFileSync(join(directory, 'privkey.pem'))
  validateCertificate(chain, key, [`*.${name}`])
  const pem = Buffer.concat([chain, Buffer.from('\n'), key])
  const destination = join(bundles(root), name + '.pem')
  const previous = stat(destination) && readFileSync(destination)
  if (previous && pem.equals(previous)) return false
  const { uid, gid } = stat(join(config, 'tls', 'privkey.pem'))
  const write = (contents) => {
    replaceFile(destination, contents, 0o600)
    if (process.getuid() === 0) chownSync(destination, uid, gid)
  }
  write(pem)
  try {
    reload(root, config)
  } catch (error) {
    if (previous) write(previous)
    else rmSync(destination)
    throw error
  }
  return true
}

function repositoryNamespace(root, domain, id, repository) {
  const registry = join(root, '.local', 'repository-domains', domain)
  mkdirSync(registry, { recursive: true, mode: 0o700 })
  const binding = join(registry, id)
  const previous = stat(binding) && readFileSync(binding, 'utf8')
  if (previous) return previous
  const slug = repository.toLowerCase().replace(/[^a-z\d]+/g, '-').replace(/^-|-$/g, '')
  const claimed = new Set(readdirSync(registry).filter((name) => repositoryId.test(name))
    .map((name) => readFileSync(join(registry, name), 'utf8')))
  const suffix = '--r' + id
  const fallback = slug.slice(0, 63 - suffix.length).replace(/-$/, '') + suffix
  const name = slug.length <= 63 && !claimed.has(slug) ? slug : fallback
  if (claimed.has(name)) throw new Error('仓库域名已被占用。')
  replaceFile(binding, name, 0o600)
  return name
}

function restrictSocket(root) {
  const socket = join(socketDir(root), 'provision.sock')
  if (!stat(socket)?.isSocket()) return
  if (process.getuid() === 0) chownSync(socket, 0, stat(join(root, 'state', 'public'))?.gid ?? 0)
  chmodSync(socket, 0o660)
}

export function serveRepositoryDomains(root, email) {
  const directory = socketDir(root)
  mkdirSync(directory, { recursive: true, mode: 0o755 })
  const socket = join(directory, 'provision.sock')
  rmSync(socket, { force: true })
  let busy = false
  const tunnelRequests = new Map()
  async function provision(id, repository) {
    const saved = savedSettings(root)
    if (!saved.root) return null
    const config = activeConfig(root)
    if (!config) throw new Error('请先应用域名配置。')
    const env = readEnv(config)
    if (env.PREVIEW_BASE_DOMAIN !== `preview.${saved.root}`) throw new Error('域名已变更，请重新确认 Cloudflare 配置。')
    const namespace = repositoryNamespace(root, saved.root, id, repository)
    const name = `${namespace}.${saved.root}`
    const tunnel = tunnelTarget()
    if (tunnel) {
      const key = `${tunnel}/${name}`
      if (!tunnelRequests.has(key)) {
        if (tunnelRequests.size >= 8) throw new Error('正在配置多个仓库域名，请稍后重试。')
        const task = (async () => {
          const [request, zone] = await cloudflareZone(saved)
          await ensureTunnelWildcard(request, zone, `*.${name}`, tunnel)
          return name
        })().finally(() => tunnelRequests.delete(key))
        tunnelRequests.set(key, task)
      }
      return tunnelRequests.get(key)
    }
    const lineage = `prbeacon-repo-${name}`
    const certificate = join(lineageRoot, lineage)
    if (stat(join(certificate, 'fullchain.pem')) && stat(join(bundles(root), name + '.pem'))) return name
    if (busy) throw new Error('另一个仓库正在申请证书，请稍后重试。')
    busy = true
    try {
      return await issueCertificate(saved, env, config, name, lineage, certificate)
    } finally {
      busy = false
    }
  }

  async function cloudflareZone(saved) {
    const token = tokenAt(root)
    if (!token) throw new Error('Cloudflare API Token 未配置。')
    const request = (path, body) => cloudflareRequest(token, path, body)
    const zone = saved.zoneId || (await request(`zones?name=${encodeURIComponent(saved.root)}`))
      .find(({ name }) => name === saved.root)?.id
    if (!zoneId.test(zone ?? '')) throw new Error('找不到 Cloudflare 区域，请在后台填写 Zone ID。')
    return [request, zone]
  }

  async function issueCertificate(saved, env, config, name, lineage, certificate) {
    const [request, zone] = await cloudflareZone(saved)
    let address = process.env.PR_PREVIEW_PUBLIC_IPV4
    if (!address) {
      const upload = await request(`zones/${zone}/dns_records?type=A&name=${encodeURIComponent(env.PREVIEW_UPLOAD_DOMAIN)}`)
      if (upload.length === 1 && upload[0].name === env.PREVIEW_UPLOAD_DOMAIN && !upload[0].proxied) address = upload[0].content
    }
    if (!isIPv4(address ?? '')) throw new Error('找不到上传域名的直连 IPv4，请配置服务公网 IPv4。')
    await ensureWildcard(request, zone, '*.' + name, { type: 'A', content: address, proxied: false, ttl: 60 })
    if (!email) throw new Error('服务器缺少证书联系邮箱 PR_PREVIEW_CERTIFICATE_EMAIL。')
    try {
      await exec('certbot', ['certonly', '--non-interactive', '--agree-tos', '--email', email, '--keep-until-expiring',
        '--dns-cloudflare', '--dns-cloudflare-credentials', credentials(root), '--dns-cloudflare-propagation-seconds', '30',
        '--cert-name', lineage, '-d', '*.' + name], { timeout: 120_000 })
    } catch {
      throw new Error('证书签发未完成，请查看服务器 Certbot 日志后重试。')
    }
    installBundle(root, config, name, certificate)
    return name
  }

  const worker = createServer(async (request, response) => {
    const path = /^\/([1-9]\d{0,19})\/([A-Za-z\d-]+\/[A-Za-z\d_.-]+)$/.exec(request.url)
    if (request.method !== 'POST' || !path || !repositoryName.test(path[2])) {
      response.writeHead(400).end()
      return
    }
    try {
      response.end(await provision(path[1], path[2]) ?? '')
    } catch (error) {
      console.error('仓库域名配置失败：%s', error.message)
      response.writeHead(503).end()
    }
  })
  worker.on('error', (error) => console.error('仓库域名服务不可用：%s', error.message))
  worker.listen(socket, () => restrictSocket(root))
  worker.unref()
  const refresh = setInterval(() => {
    if (busy) return
    try {
      const config = activeConfig(root)
      if (!config || !stat(bundles(root))) return
      for (const file of readdirSync(bundles(root))) {
        if (!file.endsWith('.pem')) continue
        const name = hostname(file.slice(0, -4))
        const path = join(lineageRoot, 'prbeacon-repo-' + name)
        if (stat(path)) installBundle(root, config, name, path)
      }
    } catch (error) {
      console.error('仓库证书同步失败：%s', error.message)
    }
  }, 3_600_000)
  refresh.unref()
  return () => {
    clearInterval(refresh)
    worker.close()
  }
}

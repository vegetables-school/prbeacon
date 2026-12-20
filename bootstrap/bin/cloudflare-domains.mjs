import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { chmodSync, chownSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { isIPv4 } from 'node:net'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'

import { hostname, readEnv, replaceFile, stat, validateCertificate } from './config.mjs'
import { activeConfig, serviceCommand } from './deployment.mjs'
import { domainManager, workerSettings, usageStatus } from './preview-domains.mjs'
import { readRepositories, repositoryAllowed, repositoryName } from './repositories.mjs'

const exec = promisify(execFile)
const repositoryId = /^[1-9]\d{0,19}$/
const zoneId = /^[a-f\d]{32}$/
const tokenPattern = /^[A-Za-z0-9_-]{20,256}$/
const tunnelIdPattern = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i
const credentials = (root) => process.env.PRBEACON_CLOUDFLARE_CREDENTIALS || join(root, '.local', 'cloudflare.ini')
const settings = (root) => join(root, '.local', 'cloudflare-domains.json')
const bundles = (root) => join(root, 'state', 'repository-tls')
const socketDir = (root) => join(root, 'state', 'domain-provisioning')
const enabled = (root) => join(socketDir(root), 'enabled')
const lineageRoot = '/etc/letsencrypt/live'
const maximumProvisions = 8
const manualLabel = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/

export function manualDomainRoot(root) {
  const config = activeConfig(root)
  if (!config) throw new Error('请先应用预览域名配置并启动服务。')
  const env = readEnv(config)
  const domain = env.PREVIEW_BASE_DOMAIN?.replace(/^preview\./, '')
  return hostname(domain)
}

function namespaceRegistry(root, domain) {
  return join(root, '.local', 'repository-domains', domain)
}

function manualMode() {
  if (tunnelTarget()) return workerSettings() ? 'workers' : 'tunnel'
  return process.env.PRBEACON_ROOTLESS !== '1' && process.env.PRBEACON_ALLOW_DIRECT_ORIGIN === '1' ? 'direct' : 'disabled'
}

export function listManualDomains(root) {
  const domain = manualDomainRoot(root)
  const registry = namespaceRegistry(root, domain)
  return { mode: manualMode(), rootDomain: domain, domains: stat(registry) ? readdirSync(registry).filter((file) =>
    file.startsWith('manual-') && manualLabel.test(file.slice(7))).map((file) => {
      const label = file.slice(7)
      if (readFileSync(join(registry, file), 'utf8') !== label) throw new Error('二级域名记录无效。')
      return { label, domain: `${label}.${domain}` }
    }).sort((a, b) => a.label.localeCompare(b.label)) : [] }
}

// Only the SSH administrator can invoke this. OIDC domain provisioning retains
// its independent GitHub repository authorization and cannot create these groups.
export async function createManualDomain(root, label, options = {}) {
  if (!manualLabel.test(label ?? '') || ['admin', 'upload', 'preview', 'login', 'www', 'api'].includes(label)) {
    throw new Error('二级域名需为 1–32 位小写字母、数字或连字符，不能使用系统保留名称。')
  }
  const domain = manualDomainRoot(root)
  const registry = namespaceRegistry(root, domain)
  mkdirSync(registry, { recursive: true, mode: 0o700 })
  const assertAvailable = () => {
    const claimed = readdirSync(registry).filter((file) => repositoryId.test(file) || file.startsWith('manual-'))
      .some((file) => readFileSync(join(registry, file), 'utf8') === label)
    if (claimed) throw new Error('二级域名已被手动站点或 GitHub 仓库占用，请选择已有分组或其他名称。')
  }
  assertAvailable()
  const saved = savedSettings(root)
  const mode = manualMode()
  if (mode === 'disabled') throw new Error('请先配置 Cloudflare Tunnel，系统不会自动开放源站。')
  if (saved.root !== domain || !zoneId.test(saved.zoneId ?? '') || !tokenAt(root)) {
    throw new Error('请先在发布配置中配置当前根域名的 Cloudflare Token 和 Zone ID。')
  }
  const request = options.request || ((path, body) => cloudflareRequest(tokenAt(root), path, body))
  const name = hostname(`${label}.${domain}`)
  if (name.length > 220) throw new Error('二级域名过长，无法为地址标识预留完整域名长度。')
  if (mode === 'workers') {
    // Reserving a group never consumes a Custom Domain.
    replaceFile(join(registry, 'manual-' + label), label, 0o600)
    return { label, domain: name }
  }
  if (mode === 'tunnel') {
    await ensureTunnelWildcard(request, saved.zoneId, `*.${name}`, tunnelTarget(), options)
  } else {
    if (options.terms !== 'yes') throw new Error('请先确认 Let’s Encrypt 服务条款。')
    const config = activeConfig(root)
    await issueCertificate(root, readEnv(config), config, name, options.email, request, saved.zoneId, options)
  }
  await checkPreviewHttps(name, options.fetch, mode === 'tunnel')
  // Recheck after network awaits: another repository may have claimed the name.
  assertAvailable()
  replaceFile(join(registry, 'manual-' + label), label, 0o600)
  return { label, domain: name }
}

export async function verifyProvisionRepository(id, name, repositories, token, request = fetch) {
  if (!repositoryId.test(id) || !repositoryName.test(name) ||
      !repositories.some((repo) => String(repo.repository_id) === id && repo.name.toLowerCase() === name.toLowerCase())) return false
  const response = await request(`https://api.github.com/repositories/${id}`, {
    headers: { Accept: 'application/vnd.github+json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
  })
  if (response.status === 404 || response.status === 451) return false
  if (!response.ok) throw new Error(`无法核实 GitHub 仓库（HTTP ${response.status}）。`)
  const repo = await response.json()
  return Boolean(Number.isSafeInteger(repo?.id) && String(repo.id) === id &&
    typeof repo.full_name === 'string' && repo.full_name.toLowerCase() === name.toLowerCase() &&
    repo.private === false && repo.visibility === 'public' && repo.disabled === false &&
    repositoryAllowed(repositories, repo.id, repo.full_name, repo.owner?.id))
}

function tokenAt(root) {
  const info = stat(credentials(root))
  if (!info?.isFile() || (info.mode & 0o077)) return ''
  const entry = /^dns_cloudflare_api_token\s*=\s*([A-Za-z0-9_-]+)[ \t]*$/m
  return entry.exec(readFileSync(credentials(root), 'utf8'))?.[1] ?? ''
}

function savedSettings(root) {
  return stat(settings(root)) ? JSON.parse(readFileSync(settings(root), 'utf8')) : {}
}

export function previewDomains(root) {
  const settings = workerSettings()
  if (!settings) return null
  const saved = savedSettings(root)
  const token = tokenAt(root)
  if (!token || saved.root !== manualDomainRoot(root) || !zoneId.test(saved.zoneId || '')) {
    throw new Error('请先保存当前预览根域名的 Cloudflare 配置。')
  }
  const mode = process.env.PRBEACON_CERTIFICATE_CLEANUP
  const certificateRequest = ['audit', 'delete'].includes(mode) ? (path, method = 'GET') => {
    const file = join(root, '.local', 'worker-certificates.token')
    const info = stat(file)
    if (!info?.isFile() || (info.mode & 0o077)) throw new Error('证书凭据不可用。')
    const credential = readFileSync(file, 'utf8').trim()
    if (!tokenPattern.test(credential) || (method !== 'GET' && mode !== 'delete')) throw new Error('禁止证书操作。')
    return cloudflareRequest(credential, path, undefined, method)
  } : null
  return domainManager(root, { ...settings, zone: saved.zoneId, domain: saved.root, certificateRequest,
    deleteCertificates: mode === 'delete' },
    (path, body, method) => cloudflareRequest(token, path, body, method))
}

// Only the authenticated admin can issue a single-use grant. The publisher
// presents it after ZIP validation and cannot choose a different hostname.
const manualGrants = new Map()
export function grantManualDomain(root, slug, domain) {
  const manager = previewDomains(root)
  if (!manager) return null
  const host = [...slug.split('.').reverse(), domain].join('.')
  const ticket = randomUUID()
  const grant = { ticket, root, cancel: () => manualGrants.delete(ticket),
    bind: recycle => manager.ensureDomain(host, 'manual/' + slug, { recycle }) }
  manualGrants.set(ticket, grant)
  return grant
}

export function cloudflareStatus(root) {
  const saved = savedSettings(root)
  const settings = workerSettings()
  const workers = settings && usageStatus(root, { ...settings, zone: saved.zoneId })
  return { workers, tokenConfigured: Boolean(tokenAt(root)), enabled: Boolean(saved.root), root: saved.root ?? '',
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
  if (process.env.PRBEACON_ROOTLESS === '1' && !tunnel) throw new Error('Rootless 仓库域名要求使用 Cloudflare Tunnel。')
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
  const workers = workerSettings()
  if (workers) {
    const zone = zones.find(item => item.id === verified)
    if (zone.account?.id !== workers.account) throw new Error('Workers 账户与预览区域不一致。')
    await request(`accounts/${workers.account}/workers/domains?zone_id=${verified}`)
  }
  mkdirSync(join(root, '.local'), { recursive: true, mode: 0o700 })
  if (token) replaceFile(credentials(root), `dns_cloudflare_api_token = ${token}\n`, 0o600)
  replaceFile(settings(root), JSON.stringify({ root: domain, zoneId: verified }), 0o600)
  replaceFile(enabled(root), domain, 0o644)
  restrictSocket(root)
}

async function cloudflareRequest(token, path, body, method = body ? 'POST' : 'GET') {
  const response = await fetch('https://api.cloudflare.com/client/v4/' + path, {
    method,
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body), signal: AbortSignal.timeout(8000), redirect: 'error',
  })
  if (method === 'DELETE' && response.status === 204) return
  const { success, result, result_info: info, data, errors } = await response.json()
  if (path === 'graphql') return response.ok && !errors?.length ? data : null
  if (Array.isArray(result) && !/[?&]page=/.test(path) && (info?.total_count > result.length || info?.total_pages > 1)) {
    throw new Error('Cloudflare 列表不完整，已停止操作。')
  }
  if (!response.ok || !success) throw new Error(`Cloudflare API 请求失败（HTTP ${response.status}）`)
  return result
}

export async function ensureWildcard(request, zone, name, record, beforeWrite = async () => {}) {
  const path = `zones/${zone}/dns_records`
  const records = await request(`${path}?name=${encodeURIComponent(name)}&per_page=5`)
  if (records.length && (records.length !== 1 || records[0].name !== name || records[0].type !== record.type ||
      records[0].content !== record.content || records[0].proxied !== record.proxied)) {
    throw new Error('通配 DNS 记录冲突，请在 Cloudflare 检查。')
  }
  await beforeWrite({ existing: records.length > 0 })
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
  current ??= existing
  if (!current) throw new Error(`请先在 Cloudflare 配置覆盖 ${name} 的边缘证书。免费通用证书通常只覆盖一级子域名。未下单或写入 DNS。`)
  for (let attempt = 0; ; attempt++) {
    if (current.hosts?.includes(name) && current.status === 'active') return
    if (!pendingCertificate.has(current.status) || !zoneId.test(current.id ?? '') || attempt === attempts || Date.now() >= deadline) {
      throw new Error('Cloudflare 边缘证书尚未生效，请检查证书状态后重跑发布。')
    }
    await wait(4000)
    current = await request(`${path}/${current.id}`)
  }
}

async function checkPreviewHttps(host, request = fetch, tunnel = true) {
  try {
    const response = await request(`https://prbeacon-edge-check.${host}/.well-known/prbeacon-edge`, {
      method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(6000),
    })
    if (response.status === 204 && (!tunnel || response.headers.has('cf-ray')) && response.headers.get('x-prbeacon-edge') === 'preview') return
  } catch {
    // DNS, TLS and origin failures all require the operator to finish the Cloudflare setup.
  }
  throw new Error('公网 HTTPS 尚未就绪，请检查 DNS 传播、证书和回源。可稍后用相同名称重试。')
}

export function ensureTunnelWildcard(request, zone, name, target, options) {
  const record = { type: 'CNAME', content: target, proxied: true, ttl: 1 }
  return ensureWildcard(request, zone, name, record, ({ existing }) =>
    existing ? checkPreviewHttps(name.slice(2), options?.fetch) : ensureEdgeCertificate(request, zone, name, options))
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
  if (previous) {
    if (!/^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/.test(previous)) throw new Error('已保存的仓库域名绑定无效。')
    return previous
  }
  const slug = repository.toLowerCase().replace(/[^a-z\d]+/g, '-').replace(/^-|-$/g, '')
  const claimed = new Set(readdirSync(registry).filter((name) => repositoryId.test(name) || name.startsWith('manual-'))
    .map((name) => readFileSync(join(registry, name), 'utf8')))
  const suffix = '-r' + id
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
  chmodSync(socket, process.env.PRBEACON_ROOTLESS === '1' ? 0o600 : 0o660)
}

async function issueCertificate(root, env, config, name, email, request, zone, options = {}) {
  const lineage = 'prbeacon-repo-' + name
  const certificate = join(lineageRoot, lineage)
  if (!email) throw new Error('服务器缺少证书联系邮箱 PR_PREVIEW_CERTIFICATE_EMAIL。')
  if (process.env.PRBEACON_ROOTLESS === '1' || process.env.PRBEACON_ALLOW_DIRECT_ORIGIN !== '1') {
    throw new Error('DNS-only 仓库域名需要显式启用直连模式。使用 Cloudflare Tunnel 可保持源站仅本机监听。')
  }
  let address = process.env.PR_PREVIEW_PUBLIC_IPV4
  if (!address) {
    const upload = await request(`zones/${zone}/dns_records?type=A&name=${encodeURIComponent(env.PREVIEW_UPLOAD_DOMAIN)}`)
    if (upload.length === 1 && upload[0].name === env.PREVIEW_UPLOAD_DOMAIN && !upload[0].proxied) address = upload[0].content
  }
  if (!isIPv4(address ?? '')) throw new Error('找不到上传域名的直连 IPv4，请配置服务公网 IPv4。')
  await ensureWildcard(request, zone, '*.' + name, { type: 'A', content: address, proxied: false, ttl: 60 })
  try {
    await (options.exec || exec)('certbot', ['certonly', '--non-interactive', '--agree-tos', '--email', email, '--keep-until-expiring',
      '--dns-cloudflare', '--dns-cloudflare-credentials', credentials(root), '--dns-cloudflare-propagation-seconds', '30',
      '--cert-name', lineage, '-d', '*.' + name], { timeout: 120_000 })
  } catch {
    throw new Error('证书签发未完成，请查看服务器 Certbot 日志后重试。')
  }
  const install = options.install || installBundle
  install(root, config, name, certificate)
  return name
}

export function serveRepositoryDomains(root, email) {
  if (process.env.PRBEACON_ROOTLESS === '1' && !process.env.PRBEACON_PREVIEW_TUNNEL_ID) return () => {}
  const directory = socketDir(root)
  mkdirSync(directory, { recursive: true, mode: 0o755 })
  const socket = join(directory, 'provision.sock')
  rmSync(socket, { force: true })
  let busy = false
  let activeRequests = 0
  const tunnelRequests = new Map()
  async function provision(id, repository, pr, address) {
    const saved = savedSettings(root)
    if (!saved.root) {
      if (workerSettings()) throw new Error('请先保存 Workers 域名配置。')
      return null
    }
    const config = activeConfig(root)
    if (!config) throw new Error('请先应用域名配置。')
    const env = readEnv(config)
    if (env.PREVIEW_BASE_DOMAIN !== `preview.${saved.root}`) throw new Error('域名已变更，请重新确认 Cloudflare 配置。')
    if (!await verifyProvisionRepository(id, repository, readRepositories(config), process.env.PREVIEW_GITHUB_READ_TOKEN || env.PREVIEW_GITHUB_READ_TOKEN)) {
      return false
    }
    const namespace = repositoryNamespace(root, saved.root, id, repository)
    const name = `${namespace}.${saved.root}`
    const tunnel = tunnelTarget()
    const manager = previewDomains(root)
    if (manager) {
      if (!address || !/^[1-9]\d{0,9}$/.test(pr || '') ||
          (address !== 'pr-' + pr && (!/^[a-z0-9](?:[a-z0-9-]{0,14}[a-z0-9])?$/.test(address || '') ||
            /^pr-[0-9]+$/.test(address)))) throw new Error('PR 编号或地址标识无效。')
      return { name, ready: await manager.ensureDomain(address + '.' + name, id + '/' + pr) }
    }
    if (tunnel) {
      const key = `${tunnel}/${name}`
      if (!tunnelRequests.has(key)) {
        const task = (async () => {
          const [request, zone] = await cloudflareZone(saved)
          await ensureTunnelWildcard(request, zone, `*.${name}`, tunnel)
          return name
        })().finally(() => tunnelRequests.delete(key))
        tunnelRequests.set(key, task)
      }
      return tunnelRequests.get(key)
    }
    if (process.env.PRBEACON_ROOTLESS === '1') throw new Error('Rootless 仓库域名要求使用 Cloudflare Tunnel。')
    const lineage = `prbeacon-repo-${name}`
    const certificate = join(lineageRoot, lineage)
    if (stat(join(certificate, 'fullchain.pem')) && stat(join(bundles(root), name + '.pem'))) return name
    if (busy) throw new Error('另一个仓库正在申请证书，请稍后重试。')
    busy = true
    try {
      const [request, zone] = await cloudflareZone(saved)
      return await issueCertificate(root, env, config, name, email, request, zone)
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

  const worker = createServer({ headersTimeout: 5000, requestTimeout: 10000, keepAliveTimeout: 1000 }, async (request, response) => {
    if (request.method === 'HEAD' && request.url === '/ready' && request.headers.host === 'localhost') {
      try {
        const ready = await previewDomains(root)?.ready(request.headers['x-prbeacon-host'], request.headers['x-prbeacon-owner'])
        response.writeHead(ready ? 204 : 202).end()
      } catch { response.writeHead(503).end() }
      return
    }
    const ticket = /^\/manual\/([a-f0-9-]{36})$/.exec(request.url)?.[1]
    if (ticket && request.method === 'POST' && request.headers.host === 'localhost') {
      const grant = manualGrants.get(ticket)
      if (!grant || grant.root !== root) return response.writeHead(403).end()
      grant.cancel()
      try {
        response.writeHead(await grant.bind(request.headers['x-prbeacon-recycle'] === '1') ? 204 : 202).end()
      } catch (error) {
        grant.error = error
        response.writeHead(503).end()
      }
      return
    }
    const path = /^\/([1-9]\d{0,19})\/([A-Za-z\d-]+\/[A-Za-z\d_.-]+)$/.exec(request.url)
    if (request.method !== 'POST' || request.headers.host !== 'localhost' || !path || !repositoryName.test(path[2]) ||
        request.headers['transfer-encoding'] || ![undefined, '0'].includes(request.headers['content-length'])) {
      response.writeHead(400).end()
      return
    }
    if (activeRequests >= maximumProvisions) {
      response.writeHead(503, { 'Retry-After': '5' }).end()
      return
    }
    activeRequests++
    try {
      const name = await provision(path[1], path[2], request.headers['x-prbeacon-pr'], request.headers['x-prbeacon-address'])
      if (name === false) response.writeHead(403).end()
      else if (name?.name) response.writeHead(name.ready ? 200 : 202).end(name.name)
      else response.end(name ?? '')
    } catch (error) {
      console.error('仓库域名配置失败：%s', error.message)
      response.writeHead(503).end()
    } finally {
      activeRequests--
    }
  })
  worker.maxConnections = maximumProvisions * 2
  worker.on('error', (error) => console.error('仓库域名服务不可用：%s', error.message))
  worker.listen(socket, () => restrictSocket(root))
  worker.unref()
  async function syncDomains() {
    try {
      if (savedSettings(root).root) await previewDomains(root)?.reconcile()
    } catch (error) { console.error('Workers 域名同步失败：%s', error.message) }
  }
  void syncDomains()
  const refresh = setInterval(() => {
    void syncDomains()
    if (busy || process.env.PRBEACON_ROOTLESS === '1') return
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

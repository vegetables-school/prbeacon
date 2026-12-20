import { fork } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { certificateNames, hasConfig, readEnv, validateCertificate } from './config.mjs'
import { cloudflareStatus, previewDomains, serveRepositoryDomains, listManualDomains, createManualDomain } from './cloudflare-domains.mjs'
import { createAccessLogin, readAccessLogin } from './admin-access-login.mjs'
import { automaticUpdates, saveUpdatePolicy } from './auto-updates.mjs'
import { openAdminAudit } from './admin-audit.mjs'
import { readRepositories } from './repositories.mjs'
import { activeConfig } from './deployment.mjs'
import { hasVerifiedDraftDns, renewalEnabled } from './renewal.mjs'
import { deploymentJobs, manualSiteCommand, maxManualUpload } from './admin-manual-sites.mjs'
import { listPreviews, listProjects, previewHealth, queryPreviewRecords } from './admin-previews.mjs'
import { readRatePolicy } from './rate-policy.mjs'
import { monitorResources } from './admin-metrics.mjs'
import { previewVisits, recentProjectVisits, visitTrend } from './admin-visits.mjs'
import { activeVersion, configuredReleaseSource, githubReleases, readJson, releaseSource, runningVersion, saveRegistryCredentials, saveReleaseSource, versionPath } from './releases.mjs'

const routes = new Set(['save', 'enable-renewal', 'apply', 'restart', 'status', 'manage-preview', 'save-cloudflare', 'save-rate-policy'])
const maxFormSize = 192 * 1024
const workerPath = fileURLToPath(new URL('./admin-worker.mjs', import.meta.url))
const digest = (text) => createHash('sha256').update(text).digest()
const uiRoot = fileURLToPath(new URL('../admin-ui/dist/', import.meta.url))
const moduleRoot = fileURLToPath(new URL('../../', import.meta.url))
const pages = new Set(['/', '/previews', '/projects', '/settings', '/updates', '/audit', '/sites'])
const assetTypes = { js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml', woff2: 'font/woff2', woff: 'font/woff', ttf: 'font/ttf', png: 'image/png' }
const policy = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"

async function readForm(request) {
  if (request.headers['content-type']?.split(';')[0] !== 'application/x-www-form-urlencoded') {
    throw new Error('需要表单数据')
  }
  let size = 0
  const chunks = []
  for await (const chunk of request) {
    size += chunk.length
    if (size > maxFormSize) throw new Error('表单超过 192 KB')
    chunks.push(chunk)
  }
  return Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString('utf8')))
}

export function serveAdmin({ directory, port, bundle, certificateEmail, fetchAccessKeys,
  accessLogin = readAccessLogin(),
}) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('后台端口必须是 1024–65535')
  const resources = monitorResources(directory)
  const checkPreviews = previewHealth(directory)
  const localHost = `127.0.0.1:${port}`
  if (bundle) {
    for (const file of ['compose.yaml', 'Caddyfile', 'Caddyfile.routes', 'Dockerfile', 'requirements.txt', 'preview/publish.py']) {
      if (!hasConfig(directory, file)) throw new Error(`压缩包缺少服务文件：${file}`)
    }
  }
  const access = createAccessLogin({ directory, adminPort: port, config: accessLogin, fetchAccessKeys })
  const origin = 'http://' + localHost
  const audit = openAdminAudit(directory)
  const version = runningVersion(moduleRoot)
  const environmentSource = releaseSource()
  let source = configuredReleaseSource(directory)
  let updates = source && githubReleases(source)
  const canInstall = () => Boolean(source && process.env.PRBEACON_SUPERVISED === '1' && process.env.PRBEACON_SIGNED_UPDATES === '1' && process.connected &&
    (process.env.PRBEACON_DYNAMIC_UPDATE_SOURCE === '1' || source.repository.toLowerCase() === environmentSource?.repository.toLowerCase()))
  const candidates = new Map()
  let stableCheck
  let stableCheckTime = 0
  let submittedAt = 0
  let busy = false
  let result

  function updateResult() {
    const status = readJson(versionPath(directory, 'update-result'))
    if (submittedAt && (!status || (status.at ?? 0) < submittedAt)) {
      if (Date.now() - submittedAt < 10000) return { phase: 'running', message: '正在准备更新。' }
      return { phase: 'error', message: '更新任务未启动，请稍后重试。' }
    }
    return status
  }

  const canSchedule = () => Boolean(canInstall() && version && process.env.PRBEACON_AUTO_UPDATE_PROTOCOL === '1' &&
    process.env.PRBEACON_UPDATE_PUBLIC_KEY_FILE)
  const automatic = automaticUpdates(directory, {
    source: () => updates, current: version,
    available: () => canSchedule() && !busy && updateResult()?.phase !== 'running',
    submit(candidate) {
      audit.record('system', 'auto-install', candidate.tag, 'requested')
      submittedAt = Date.now()
      process.send({ install: candidate })
    },
  })

  async function checkUpdates(channel) {
    const checker = updates
    const repository = source.repository
    candidates.delete(channel)
    const candidate = await checker.latest(channel, version)
    if (checker !== updates) return { candidate: null }
    if (!candidate) {
      candidates.delete(channel)
      return { candidate: null }
    }
    const { tag, sha, message, notes, comparison, publishedAt, commitUrl, compareUrl, aheadBy, behindBy } = candidate
    const selection = digest(JSON.stringify([repository, tag, sha, candidate.manifestDigest, candidate.bundle, candidate.image, candidate.signature])).toString('hex')
    const installed = activeVersion(directory)
    const signatureStatus = !process.env.PRBEACON_UPDATE_PUBLIC_KEY_FILE ? 'key-missing'
      : candidate.signature?.size === 64 ? 'available' : 'unsigned'
    const installable = signatureStatus === 'available' && !['same', 'behind'].includes(comparison) && ![installed?.current?.tag, installed?.previous?.tag, installed?.current?.stack?.tag, installed?.previous?.stack?.tag, version?.tag].includes(tag)
    candidates.set(channel, { selection, candidate, installable })
    return { candidate: { tag, sha, message, notes, comparison, publishedAt, commitUrl, compareUrl, aheadBy, behindBy, selection, installable, signatureStatus } }
  }

  function checkStable(force = false) {
    if (force || !stableCheck || Date.now() - stableCheckTime >= 10 * 60 * 1000) {
      stableCheckTime = Date.now()
      stableCheck = checkUpdates('stable').catch((error) => ({ error: error.message }))
    }
    return stableCheck
  }

  function cookie(request, name) {
    const prefix = `${name}=`
    return (request.headers.cookie || '').split(/;\s*/).find((item) => item.startsWith(prefix))?.slice(prefix.length)
  }

  function record(action, target = '', outcome = 'success') {
    try {
      audit.record(accessLogin.email, action, target, outcome)
    } catch {
      console.error('无法保存后台审计记录。')
    }
  }

  function startJob(action, fields) {
    const previewAction = action === 'manage-preview' && /^(?:unpublish|reopen|delete)$/.test(fields.operation) &&
      /^\d{1,20}$/.test(fields.repositoryId) && /^\d{1,10}$/.test(fields.pr)
    const auditAction = previewAction ? 'preview-' + fields.operation : action
    const target = previewAction ? fields.repositoryId + '/PR-' + fields.pr : ''
    record(auditAction, target, 'requested')
    const env = { ...process.env }
    delete env.PRBEACON_RELEASE_TOKEN
    const child = fork(workerPath, [], { env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
    busy = true
    result = undefined
    child.once('message', (message) => { result = message })
    child.once('error', () => { result = { message: '后台任务无法启动。', failed: true } })
    child.once('close', () => {
      busy = false
      result ??= { message: '后台任务意外停止。', failed: true }
      record(auditAction, target, result.failed ? 'failed' : 'success')
    })
    child.send({ action, fields, directory, certificateEmail, port }, (error) => {
      if (error) child.kill()
    })
  }

  function dashboard() {
    let env = {}
    let repositories = ''
    let names = []
    let certificate = false
    let certificateExpiresAt
    let certificateError
    let dnsVerified = false
    let activeDomain = false
    let activeNames = []
    let configError
    let ratePolicy
    try {
      ratePolicy = readRatePolicy(directory)
      env = readEnv(directory)
      repositories = readRepositories(directory).map(({ name }) => name).join('\n')
      if (env.PREVIEW_BASE_DOMAIN && env.PREVIEW_UPLOAD_DOMAIN) names = certificateNames(directory, env)
      if (names.length) {
        dnsVerified = hasVerifiedDraftDns(directory, env)
      }
      const active = activeConfig(directory)
      if (active) {
        const activeEnv = readEnv(active)
        activeNames = certificateNames(active, activeEnv)
        activeDomain = activeNames.every((host, index) => host === names[index])
      }
      if (names.length) {
        try {
          if (hasConfig(directory, 'tls/fullchain.pem') && hasConfig(directory, 'tls/privkey.pem')) {
            certificate = true
            const cert = validateCertificate(readFileSync(join(directory, 'tls/fullchain.pem')),
              readFileSync(join(directory, 'tls/privkey.pem')), names)
            certificateExpiresAt = cert.validToDate.toISOString()
          }
        } catch {
          certificateError = '已保存的证书与当前域名不匹配、已过期或无法读取。请重新绑定证书。'
        }
      }
    } catch (error) {
      configError = error.message
    }
    return {
      domain: env.PREVIEW_PUBLIC_ROOT_DOMAIN ? env.PREVIEW_ROOT_DOMAIN ?? '' : '',
      previewDomain: env.PREVIEW_PUBLIC_ROOT_DOMAIN || env.PREVIEW_ROOT_DOMAIN || '',
      repositories, names, certificate, certificateExpiresAt, certificateError, dnsVerified, activeDomain, activeNames,
      result, busy, configError, certificateEmail, ratePolicy,
      renewal: renewalEnabled(directory), cloudflare: cloudflareStatus(directory),
      updateSource: {
        repository: source?.repository ?? '', fallback: environmentSource?.repository ?? '',
        ghcrCredentialsConfigured: Boolean(source?.ghcr?.managed || (source?.ghcr?.username && source.ghcr.tokenFile)),
      },
    }
  }

  const server = createServer(async (request, response) => {
    const reply = (status, content, type = 'text/html') => {
      response.writeHead(status, {
        'Content-Type': `${type}; charset=utf-8`,
        'Cache-Control': 'no-store',
        'Content-Security-Policy': policy,
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'same-origin',
      })
      response.end(content)
    }
    const json = (status, data) => reply(status, JSON.stringify(data), 'application/json')
    const host = request.headers.host
    const proxied = ['cf-ray', 'cf-connecting-ip', 'cf-access-jwt-assertion', 'forwarded',
      'x-forwarded-host', 'x-forwarded-for', 'x-forwarded-proto']
      .some((header) => request.headers[header] !== undefined)
    if (host !== localHost || proxied) {
      return json(request.url === '/healthz' ? 404 : 403, { message: 'Invalid host' })
    }
    if (request.method === 'GET' && request.url === '/healthz') {
      return json(200, { pid: process.pid, sha: version?.sha ?? null })
    }
    const accessCookie = cookie(request, access.sessionCookie)
    const authorized = () => access.signedIn(accessCookie)

    if (!request.url?.startsWith('/') || request.url.startsWith('//')) return json(400, { message: 'Invalid request target' })
    let url
    try {
      url = new URL(request.url, origin)
    } catch {
      return json(400, { message: 'Invalid request target' })
    }
    if (url.origin !== origin) return json(400, { message: 'Invalid request origin' })

    if (request.method === 'GET') {
      const asset = /^\/assets\/([A-Za-z0-9_.-]+)\.([a-z0-9]+)$/.exec(url.pathname)
      if (pages.has(url.pathname) || (asset && Object.hasOwn(assetTypes, asset[2]))) {
        const index = pages.has(url.pathname)
        try {
          return reply(200, readFileSync(join(uiRoot, index ? 'index.html' : url.pathname.slice(1))),
            index ? 'text/html' : assetTypes[asset[2]])
        } catch {
          return reply(index ? 503 : 404, index ? '请先构建管理界面。' : 'Not found', 'text/plain')
        }
      }
      if (url.pathname === '/api/session') return json(200, access.status(accessCookie))
      if (!authorized()) return json(401, { message: '请先登录管理后台。' })
      if (url.pathname === '/api/deployments') {
        try { return json(200, deploymentJobs(directory)) }
        catch { return json(503, { message: '无法读取部署任务，请稍后重试。' }) }
      }
      if (url.pathname === '/api/manual-domains') {
        try { return json(200, listManualDomains(directory)) }
        catch (error) { return json(400, { message: error.message }) }
      }
      if (url.pathname === '/api/manual-sites') {
        try {
          return json(200, await manualSiteCommand(directory, url.searchParams.get('view') === 'deleted' ? 'deleted' : 'list'))
        } catch (error) {
          return json(error instanceof RangeError ? 400 : 503, { message: error.message })
        }
      }
      if (url.pathname === '/api/audit') {
        try {
          return json(200, { events: audit.events({
            actor: url.searchParams.get('actor')?.trim() ?? '',
            action: url.searchParams.get('action') ?? '',
            outcome: url.searchParams.get('outcome') ?? '',
          }) })
        } catch {
          return json(500, { message: '无法读取审计记录。' })
        }
      }
      if (url.pathname === '/api/updates/status') return json(200, { status: updateResult(), scheduler: canInstall(), automatic: automatic.status(), current: version })
      if (url.pathname === '/api/updates') {
        return json(200, {
          current: version, stack: activeVersion(directory)?.current?.stack ?? null, configured: Boolean(updates), repository: source?.repository ?? null,
          ghcrCredentialsConfigured: Boolean(source?.ghcr?.managed || (source?.ghcr?.username && source.ghcr.tokenFile)),
          canConfigureGhcr: Boolean(source),
          canInstall: canInstall(), status: updateResult(), canSchedule: canSchedule(), automatic: automatic.status(),
          stable: updates ? await checkStable() : null,
        })
      }
      if (url.pathname === '/api/updates/test-builds') {
        if (!updates) return json(409, { message: '请先为服务配置发布仓库。' })
        const page = url.searchParams.get('page') ?? '1'
        if (!/^[1-9]\d{0,5}$/.test(page)) return json(400, { message: '无效的页码。' })
        const checker = updates
        try {
          const builds = await checker.testBuilds(Number(page))
          if (checker !== updates) return json(409, { message: '更新源已变更，请重新检查开放 PR。' })
          return json(200, builds)
        } catch (error) {
          return json(502, { message: error.message })
        }
      }
      if (url.pathname === '/api/config') return json(200, dashboard())
      if (url.pathname === '/api/resources') {
        try {
          return json(200, resources.snapshot())
        } catch {
          return json(500, { message: '无法读取服务器资源指标。' })
        }
      }
      if (url.pathname === '/api/visits') {
        try {
          return json(200, await previewVisits(directory, url.searchParams.get('preview')))
        } catch (error) {
          if (error instanceof RangeError) return json(400, { message: '预览编号无效。' })
          return json(500, { message: '无法读取页面访问记录。' })
        }
      }
      if (url.pathname === '/api/visit-trend') {
        try {
          return json(200, await visitTrend(directory, url.searchParams.get('repository'), url.searchParams.get('pr')))
        } catch (error) {
          if (error instanceof RangeError) return json(400, { message: error.message })
          return json(500, { message: '无法读取访问趋势。' })
        }
      }
      if (url.pathname === '/api/preview-records') {
        try {
          const records = queryPreviewRecords(directory, {
            repositoryId: url.searchParams.get('repository') ?? undefined,
            view: url.searchParams.get('view') ?? undefined,
            page: url.searchParams.get('page') ?? undefined,
            limit: url.searchParams.get('limit') ?? undefined,
          })
          return records ? json(200, records) : json(503, { message: '预览记录数据库尚未准备好。' })
        } catch (error) {
          if (error instanceof RangeError) return json(400, { message: error.message })
          return json(500, { message: '无法读取预览记录数据库。' })
        }
      }
      if (url.pathname === '/api/previews') {
        try {
          return json(200, await listPreviews(directory, {
            repositoryId: url.searchParams.get('repository') ?? undefined,
            view: url.searchParams.get('deleted') === '1' ? 'deleted'
              : url.searchParams.get('with-tombstones') === '1' ? 'latest' : 'current',
          }))
        } catch (error) {
          if (error instanceof RangeError) return json(400, { message: error.message })
          return json(500, { message: '无法读取预览记录。' })
        }
      }
      if (url.pathname === '/api/projects') {
        try {
          const projects = await listProjects(directory, {
            includeStorage: url.searchParams.get('storage') === '1', includeQuota: url.searchParams.get('quota') === '1',
          })
          if (url.searchParams.get('visits') !== '1') return json(200, projects)
          const visits = await recentProjectVisits(directory, projects.map(({ repositoryId }) => repositoryId)).catch(() => new Map())
          return json(200, projects.map((project) => ({ ...project, visits24h: visits.get(project.repositoryId) ?? null })))
        } catch {
          return json(500, { message: '无法读取仓库汇总。' })
        }
      }
      if (url.pathname === '/api/preview-health') {
        try {
          return json(200, await checkPreviews(url.searchParams.getAll('preview')))
        } catch (error) {
          if (error instanceof RangeError) return json(400, { message: error.message })
          return json(500, { message: '无法探测预览地址。' })
        }
      }
      return json(404, { message: 'Not found' })
    }

    if (request.method !== 'POST') return json(404, { message: 'Not found' })
    if (request.headers.origin !== origin) return json(403, { message: 'Invalid origin' })
    try {
      const path = url.pathname.slice(1)
      if (path === 'api/access/complete') {
        const { proof } = await readForm(request)
        const cookies = access.complete(cookie(request, access.flowCookie), proof)
        if (!cookies) return json(403, { message: '登录确认无效或已过期，请重新发起 Cloudflare 登录。' })
        response.setHeader('Set-Cookie', cookies)
        record('login')
        return json(200, {})
      }
      if (path === 'login') {
        if (authorized()) return json(200, access.status(accessCookie))
        const flow = access.begin(cookie(request, access.flowCookie))
        if (!flow) return json(429, { message: '当前登录请求过多，请稍后再试。' })
        response.setHeader('Set-Cookie', flow.cookie)
        return json(200, { url: flow.url })
      }
      if (!authorized()) return json(401, { message: '请先登录管理后台。' })
      if (path === 'logout') {
        response.setHeader('Set-Cookie', access.logout(cookie(request, access.flowCookie)))
        record('logout')
        return json(200, {})
      }
      if (path === 'api/worker-usage') {
        if (busy) return json(409, { message: '后台任务正在运行，请稍后重试。' })
        busy = true
        try {
          const manager = previewDomains(directory)
          if (!manager) return json(400, { message: '未启用 Workers 域名管理。' })
          await manager.refreshUsage()
          return json(200, cloudflareStatus(directory).workers)
        } catch {
          return json(502, { message: '无法同步 Workers 用量，请检查配置和读取权限。' })
        } finally { busy = false }
      }
      if (path === 'api/manual-domains') {
        if (busy || updateResult()?.phase === 'running') return json(409, { message: '后台任务正在运行，请稍后重试。' })
        const { label, terms } = await readForm(request)
        if (busy || updateResult()?.phase === 'running' || !authorized()) return json(409, { message: '登录或任务状态已变更，请刷新后重试。' })
        busy = true
        record('manual-domain-create', label?.slice(0, 32), 'requested')
        try {
          const domain = await createManualDomain(directory, label, { terms, email: certificateEmail })
          record('manual-domain-create', label, 'success')
          return json(200, domain)
        } catch (error) {
          record('manual-domain-create', label?.slice(0, 32), 'failed')
          return json(400, { message: error.message })
        } finally { busy = false }
      }
      if (path === 'api/manual-sites/deploy' || path === 'api/manual-sites/manage') {
        if (busy || updateResult()?.phase === 'running') return json(409, { message: '后台任务正在运行，请稍后重试。' })
        let operation = 'deploy'
        let fields
        if (path.endsWith('/deploy')) {
          const length = Number(request.headers['content-length'])
          if (request.headers['content-type'] !== 'application/zip' || !Number.isSafeInteger(length) || length < 1 || length > maxManualUpload) {
            response.setHeader('Connection', 'close')
            return json(413, { message: '请上传不超过 100 MiB 的 ZIP 文件。' })
          }
          fields = { slug: url.searchParams.get('slug'),
            expected: url.searchParams.get('expected') ?? '', create: url.searchParams.get('create') === '1', length }
        } else {
          fields = await readForm(request)
          operation = fields.operation
          if (!['unpublish', 'reopen', 'delete', 'retry'].includes(operation)) return json(400, { message: '无效的站点操作。' })
        }
        // Identity comes from the verified Access configuration, never from the form.
        fields.actor = accessLogin.email
        if (busy || updateResult()?.phase === 'running' || !authorized()) return json(409, { message: '登录或任务状态已变更，请刷新后重试。' })
        busy = true
        const target = typeof fields.slug === 'string' ? fields.slug.slice(0, 65) : ''
        record('manual-site-' + operation, target, 'requested')
        try {
          const site = await manualSiteCommand(directory, operation, fields, operation === 'deploy' ? request : undefined)
          record('manual-site-' + operation, target, site.phase === 'waiting' ? 'waiting' : 'success')
          return json(200, site)
        } catch (error) {
          record('manual-site-' + operation, target, 'failed')
          if (error.status === 429) response.setHeader('Retry-After', String(error.retryAfter))
          return json(error.status === 429 ? 429 : error instanceof RangeError ? 400 : 503, { message: error.message })
        } finally {
          busy = false
        }
      }
      if (path === 'api/updates/automatic') {
        const fields = await readForm(request)
        if (!authorized()) return json(401, { message: '请重新登录。' })
        if (!source || fields.repository !== source.repository || busy || updateResult()?.phase === 'running') {
          return json(409, { message: '后台忙或更新源已变更，请刷新后重试。' })
        }
        if (!['0', '1'].includes(fields.enabled)) return json(400, { message: '自动更新开关无效。' })
        const policy = { enabled: fields.enabled === '1', channel: fields.channel, minutes: Number(fields.minutes) }
        if (policy.enabled && !canSchedule()) return json(409, { message: '请先升级监督进程并配置更新签名公钥。' })
        saveUpdatePolicy(directory, source.repository, policy)
        automatic.start()
        record('update-policy', policy.enabled ? policy.channel + '/' + policy.minutes : 'off')
        return json(200, automatic.status())
      }
      if (path === 'api/updates/source') {
        const { repository } = await readForm(request)
        if (updateResult()?.phase === 'running') return json(409, { message: '版本更新正在运行。' })
        if (typeof repository !== 'string') return json(400, { message: '请填写 GitHub 仓库 OWNER/REPO。' })
        if (!authorized()) return json(401, { message: '登录已失效，请重新登录。' })
        try {
          record('update-release-source', repository, 'requested')
          saveReleaseSource(directory, repository)
          source = configuredReleaseSource(directory)
          updates = source && githubReleases(source)
          automatic.start()
          candidates.clear()
          stableCheck = undefined
          return json(200, { repository: source?.repository ?? '', fallback: environmentSource?.repository ?? '' })
        } catch (error) {
          if (error instanceof RangeError) return json(400, { message: error.message })
          return json(500, { message: '无法保存更新源。' })
        }
      }
      if (path === 'api/updates/ghcr-credentials') {
        const { repository, username, token } = await readForm(request)
        if (!source || repository !== source.repository) return json(409, { message: '更新源已变更，请刷新页面后重试。' })
        if (updateResult()?.phase === 'running') return json(409, { message: '版本更新正在运行。' })
        if (!authorized()) return json(401, { message: '登录已失效，请重新登录。' })
        try {
          record('update-ghcr-credentials', repository, 'requested')
          saveRegistryCredentials(directory, repository, username?.trim(), token?.trim())
          source = configuredReleaseSource(directory)
          updates = githubReleases(source)
          candidates.delete('preview')
          stableCheck = undefined
          return json(200, { ghcrCredentialsConfigured: true })
        } catch (error) {
          if (error instanceof RangeError) return json(400, { message: error.message })
          return json(500, { message: '无法保存 GHCR 读取凭据。' })
        }
      }
      if (path === 'api/updates/check-stable' || path === 'api/updates/check-preview' || path === 'api/updates/install') {
        if (!updates) return json(409, { message: '请先为服务配置发布仓库。' })
        if (path.endsWith('check-stable')) return json(200, await checkStable(true))
        if (path.endsWith('check-preview')) {
          try {
            return json(200, await checkUpdates('preview'))
          } catch (error) {
            return json(502, { message: error.message })
          }
        }
        const { channel, selection } = await readForm(request)
        const available = candidates.get(channel)
        if (!canInstall() || !available?.installable || available.selection !== selection) {
          return json(409, { message: '候选版本已失效，或后台未以支持更新的方式启动。' })
        }
        if (busy || updateResult()?.phase === 'running') return json(409, { message: '已有后台任务正在运行。' })
        if (!authorized()) return json(401, { message: '登录已失效，请重新登录。' })
        record('install-version', available.candidate.tag, 'requested')
        submittedAt = Date.now()
        process.send({ install: { ...available.candidate, repository: source.repository } })
        return json(202, { busy: true })
      }
      if (!path.startsWith('api/') || !routes.has(path.slice(4))) return json(404, { message: 'Not found' })
      const fields = await readForm(request)
      if (busy || updateResult()?.phase === 'running') return json(409, { message: '后台任务正在运行，请稍后重试。' })
      if (!authorized()) return json(401, { message: '登录已失效，请重新登录。' })
      startJob(path.slice(4), fields)
      return json(202, { busy: true })
    } catch {
      return json(400, { message: '无法处理请求，请检查输入后重试。' })
    }
  })

  const sampler = setInterval(resources.sample, 2000)
  sampler.unref()
  server.once('close', () => {
    automatic.stop()
    clearInterval(sampler)
    audit.close()
  })
  server.on('error', (error) => {
    console.error(`管理后台启动失败：${error.message}`)
    process.exitCode = 1
  })
  access.callback.on('error', (error) => server.emit('error', error))
  server.on('error', () => access.callback.close())
  server.once('close', () => access.callback.close())
  access.callback.listen(accessLogin.port, '127.0.0.1', () => {
    server.listen(port, '127.0.0.1', () => {
      server.once('close', serveRepositoryDomains(directory, certificateEmail))
      if (canSchedule()) automatic.start()
      console.log('管理后台 ' + origin)
    })
  })
  return server
}

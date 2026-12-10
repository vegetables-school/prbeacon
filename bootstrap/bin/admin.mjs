import { fork } from 'node:child_process'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { certificateNames, hasConfig, readEnv, replaceFile, stat, validateCertificate } from './config.mjs'
import { cloudflareStatus, serveRepositoryDomains } from './cloudflare-domains.mjs'
import { accessVerifier } from './admin-access.mjs'
import { createAccessLogin, readAccessLogin } from './admin-access-login.mjs'
import { AccountError, openAdminAccounts } from './admin-accounts.mjs'
import { inspectCloudflare } from './admin-cloudflare.mjs'
import { githubAdmin, importedAccess, readAdminSettings, saveAdminSettings } from './admin-setup.mjs'
import { completeLogin, GitHubLoginUnavailable, startLogin } from './admin-login.mjs'
import { readOwners } from './owners.mjs'
import { activeConfig } from './deployment.mjs'
import { hasVerifiedDraftDns, renewalEnabled } from './renewal.mjs'
import { listPreviews, listProjects, previewHealth, queryPreviewRecords } from './admin-previews.mjs'
import { readRatePolicy } from './rate-policy.mjs'
import { monitorResources } from './admin-metrics.mjs'
import { previewVisits, recentProjectVisits, visitTrend } from './admin-visits.mjs'
import { activeVersion, configuredReleaseSource, githubReleases, readJson, releaseSource, runningVersion, saveReleaseSource, versionPath } from './releases.mjs'

const routes = new Set(['save', 'enable-renewal', 'apply', 'restart', 'status', 'manage-preview', 'save-cloudflare', 'save-rate-policy'])
const sessionAge = 8 * 60 * 60
const maxFormSize = 192 * 1024
const workerPath = fileURLToPath(new URL('./admin-worker.mjs', import.meta.url))
const digest = (text) => createHash('sha256').update(text).digest()
const uiRoot = fileURLToPath(new URL('../admin-ui/dist/', import.meta.url))
const moduleRoot = fileURLToPath(new URL('../../', import.meta.url))
const pages = new Set(['/', '/previews', '/projects', '/settings', '/updates', '/admin-access', '/accounts'])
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

export function serveAdmin({ directory, port, bundle, oauth: defaults = {}, certificateEmail, access, fetchAccessKeys,
  fetchCloudflare, localAuth = process.env.PRBEACON_LOCAL_AUTH,
  accessLogin = localAuth === 'cloudflare-access' ? readAccessLogin() : undefined, onSetupCode = (code) => console.log('首次设置码：' + code),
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
  if (accessLogin && access) throw new Error('SSH + Cloudflare 登录不能与旧的公网后台模式同时启用。')
  const sshAccess = accessLogin && createAccessLogin({ directory, adminPort: port, config: accessLogin, fetchAccessKeys })
  const configured = !sshAccess && readAdminSettings(directory, 'admin-auth')
  const initialAdmin = defaults.allowedUser && defaults.clientId ? defaults : configured
  const imported = !sshAccess && !access && readAdminSettings(directory, 'admin-public-access')
  const github = !sshAccess && initialAdmin && githubAdmin(initialAdmin)
  const remoteGithub = imported?.github ? githubAdmin(imported.github) : github
  if ((access || imported) && !remoteGithub) throw new Error('公网管理要求配置 GitHub 管理员。')
  const accounts = !sshAccess && !access && (localAuth === 'authy' || !github ||
    stat(join(directory, '.local', 'admin-identity', 'admin.sqlite'))) ? openAdminAccounts(directory) : undefined
  let setupCode = accounts && !accounts.initialized() ? randomBytes(16).toString('hex') : undefined
  const authyCookie = 'prbeacon_authy_' + port
  const local = createAuth(undefined, github)
  let remote = access ? createAuth(access, remoteGithub) : imported ? createAuth(importedAccess(imported), remoteGithub) : undefined
  let candidate
  let inspecting = false
  const version = runningVersion(moduleRoot)
  const environmentSource = releaseSource()
  let source = configuredReleaseSource(directory)
  let updates = source && githubReleases(source)
  const canInstall = () => Boolean(source && process.env.PRBEACON_SUPERVISED === '1' && process.connected &&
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
    const selection = digest(JSON.stringify([repository, tag, sha, candidate.manifestDigest, candidate.bundle, candidate.image])).toString('hex')
    const installed = activeVersion(directory)
    const installable = !['same', 'behind'].includes(comparison) && ![installed?.current?.tag, installed?.previous?.tag, version?.tag].includes(tag)
    candidates.set(channel, { selection, candidate, installable })
    return { candidate: { tag, sha, message, notes, comparison, publishedAt, commitUrl, compareUrl, aheadBy, behindBy, selection, installable } }
  }

  function checkStable() {
    if (!stableCheck || Date.now() - stableCheckTime >= 10 * 60 * 1000) {
      stableCheckTime = Date.now()
      stableCheck = checkUpdates('stable').catch((error) => ({ error: error.message }))
    }
    return stableCheck
  }

  function createAuth(remoteAccess, admin) {
    const prefix = remoteAccess ? '__Host-' : ''
    const auth = {
      admin, access: remoteAccess, origin: remoteAccess ? 'https://' + remoteAccess.host : 'http://' + localHost,
      flowCookie: `${prefix}pr_preview_device_${port}`,
      cookieName: `${prefix}pr_preview_admin_${port}`,
      sessionFile: join(directory, '.local', `admin-session-${port}${remoteAccess ? '-access' : ''}.json`),
      accessConfig: remoteAccess ? digest(JSON.stringify(remoteAccess)).toString('hex') : '',
      verifyAccess: remoteAccess && accessVerifier(remoteAccess, fetchAccessKeys),
      setCookie: (name, value, age) =>
        `${name}=${value}; Path=/; HttpOnly; SameSite=${remoteAccess ? 'Strict' : 'Lax'}; Max-Age=${age}${remoteAccess ? '; Secure' : ''}`,
    }
    auth.session = admin && readSession(auth)
    return auth
  }

  function readSession({ sessionFile, access, accessConfig, admin }) {
    try {
      const file = stat(sessionFile)
      if (!file?.isFile() || (file.mode & 0o077) !== 0 || file.size > 1024) return undefined
      const stored = JSON.parse(readFileSync(sessionFile, 'utf8'))
      if (typeof stored.digest !== 'string' || stored.owner !== admin.allowedUser.toLowerCase() || stored.clientId !== admin.clientId ||
          !Number.isSafeInteger(stored.expires) || stored.expires <= Date.now() ||
          !/^[0-9a-f]{64}$/.test(stored.digest)) return undefined
      if (access && (stored.accessConfig !== accessConfig ||
          typeof stored.subject !== 'string' || !stored.subject || stored.subject.length > 128)) return undefined
      return { digest: Buffer.from(stored.digest, 'hex'), expires: stored.expires, subject: stored.subject }
    } catch {
      return undefined
    }
  }

  function saveSession(auth, token, subject, admin) {
    const next = { digest: digest(token), expires: Date.now() + sessionAge * 1000, subject }
    mkdirSync(join(directory, '.local'), { recursive: true, mode: 0o700 })
    replaceFile(auth.sessionFile, JSON.stringify({
      owner: admin.allowedUser.toLowerCase(), clientId: admin.clientId, accessConfig: auth.accessConfig,
      subject, expires: next.expires, digest: next.digest.toString('hex'),
    }) + '\n', 0o600)
    auth.session = next
  }

  function cookie(request, name) {
    const prefix = `${name}=`
    return (request.headers.cookie || '').split(/;\s*/).find((item) => item.startsWith(prefix))?.slice(prefix.length)
  }

  function signedIn(request, { session, cookieName, admin }, subject) {
    const token = cookie(request, cookieName)
    return admin && session && subject === session.subject && Date.now() < session.expires &&
      token && timingSafeEqual(digest(token), session.digest)
  }

  function sessionStatus(auth) {
    return { user: auth.admin.allowedUser, sessionRemainingMs: Math.max(0, auth.session.expires - Date.now()),
      ...(auth === candidate?.auth ? { pendingPublicActivation: true } : {}) }
  }

  function loginFlow(request, { pending, flowCookie }, subject) {
    return pending && subject === pending.subject && pending.expires > Date.now() &&
      cookie(request, flowCookie) === pending.key ? pending : undefined
  }

  function flowStatus(flow) {
    return flow ? { userCode: flow.userCode, expires: flow.expires,
      retryAfterMs: Math.max(1000, flow.next - Date.now()) } : null
  }

  function publicStatus(auth) {
    return {
      editable: auth === local && !access,
      ...(auth === local && accounts ? { needsGithub: !github } : {}),
      enabled: Boolean(remote),
      host: remote?.access.host,
      candidate: auth === local && candidate ? {
        ...candidate.summary, selection: candidate.selection, expiresAt: candidate.expiresAt, verified: Boolean(candidate.verified),
      } : null,
    }
  }

  function startJob(action, fields, actor) {
    const previewAction = action === 'manage-preview' && /^(?:unpublish|reopen|delete)$/.test(fields.operation) &&
      /^\d{1,20}$/.test(fields.repositoryId) && /^\d{1,10}$/.test(fields.pr)
    const auditAction = previewAction ? 'preview-' + fields.operation : action
    const target = previewAction ? fields.repositoryId + '/PR-' + fields.pr : ''
    if (accounts) accounts.audit(actor, auditAction, target, 'requested')
    const env = { ...process.env }
    delete env.PR_PREVIEW_ADMIN_CLIENT_ID
    delete env.PRBEACON_RELEASE_TOKEN
    const child = fork(workerPath, [], { env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
    busy = true
    result = undefined
    child.once('message', (message) => { result = message })
    child.once('error', () => { result = { message: '后台任务无法启动。', failed: true } })
    child.once('close', () => {
      busy = false
      result ??= { message: '后台任务意外停止。', failed: true }
      if (accounts) {
        try { accounts.audit(actor, auditAction, target, result.failed ? 'failed' : 'success') } catch {
          console.error('无法保存后台操作结果。')
        }
      }
    })
    child.send({ action, fields, directory, certificateEmail, port }, (error) => {
      if (error) child.kill()
    })
  }

  function dashboard() {
    let env = {}
    let owners = ''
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
      owners = readOwners(directory).map(({ login }) => login).join('\n')
      if (env.PREVIEW_BASE_DOMAIN && env.PREVIEW_UPLOAD_DOMAIN) names = certificateNames(directory, env)
      if (names.length) {
        dnsVerified = hasVerifiedDraftDns(directory, env)
      }
      const active = activeConfig(directory)
      if (active) {
        activeNames = certificateNames(active, readEnv(active))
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
      owners, names, certificate, certificateExpiresAt, certificateError, dnsVerified, activeDomain, activeNames,
      result, busy, configError, certificateEmail, ratePolicy,
      renewal: renewalEnabled(directory), cloudflare: cloudflareStatus(directory),
      updateSource: { repository: source?.repository ?? '', fallback: environmentSource?.repository ?? '' },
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
    if (candidate?.expiresAt <= Date.now()) candidate = undefined
    const host = request.headers.host
    const proxied = ['cf-ray', 'cf-connecting-ip', 'cf-access-jwt-assertion', 'x-forwarded-host', 'forwarded']
      .some((header) => request.headers[header] !== undefined)
    if (request.method === 'GET' && request.url === '/healthz') {
      return host === localHost && (!sshAccess || !proxied)
        ? json(200, { pid: process.pid, sha: version?.sha ?? null })
        : json(404, { message: 'Not found' })
    }
    let auth
    if (host === localHost && !access && !proxied) auth = local
    else if (host && host === remote?.access.host) auth = remote
    else if (host && host === candidate?.auth.access.host) auth = candidate.auth
    if (!auth) return json(403, { message: 'Invalid host' })
    const subject = auth.verifyAccess && await auth.verifyAccess(request.headers['cf-access-jwt-assertion'])
    if (auth.access && !subject) return json(403, { message: '请先通过 Cloudflare Access 验证。' })
    if (auth !== local && auth !== remote && auth !== candidate?.auth) return json(403, { message: '公网验证已失效。' })
    const { origin, flowCookie, cookieName, setCookie } = auth
    const verifying = auth === candidate?.auth
    const authy = auth === local && accounts
    const authyToken = authy && cookie(request, authyCookie)
    const localSession = authy && accounts.session(authyToken)
    const accessCookie = sshAccess && cookie(request, sshAccess.sessionCookie)
    const authorized = () => {
      if (sshAccess) return sshAccess.signedIn(accessCookie)
      return authy ? accounts.session(authyToken) : signedIn(request, auth, subject)
    }
    const role = authy ? localSession?.role : 'owner'
    const actor = sshAccess ? accessLogin.email : authy ? localSession?.name : auth.admin?.allowedUser
    const authySession = ({ name, role, expires }) => ({ user: name, role, sessionRemainingMs: Math.max(0, expires - Date.now()) })
    const setAuthyCookie = (value, age) => `${authyCookie}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}`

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
      if (url.pathname === '/api/session') {
        if (sshAccess) return json(200, sshAccess.status(accessCookie))
        if (authy) return json(200, { method: 'authy', setup: !accounts.initialized(), ...(localSession ? authySession(localSession) : {}) })
        const login = signedIn(request, auth, subject) ? sessionStatus(auth) : { flow: flowStatus(loginFlow(request, auth, subject)) }
        return json(200, { ...login, ...(auth.access ? { access: 'cloudflare' } : {}) })
      }
      if (!authorized()) return json(401, { message: '请先登录管理后台。' })
      if (verifying) return json(403, { message: '请回到本机后台启用公网管理。' })
      if (url.pathname === '/api/accounts') {
        if (!authy || role !== 'owner') return json(403, { message: '请使用本机所有者账号管理用户。' })
        return json(200, { users: accounts.users(), events: accounts.events({
          actor: url.searchParams.get('actor')?.trim() ?? '',
          action: url.searchParams.get('action') ?? '',
          outcome: url.searchParams.get('outcome') ?? '',
        }) })
      }
      if (url.pathname === '/api/admin-access' && !sshAccess) return json(200, publicStatus(auth))
      if (url.pathname === '/api/updates/status') return json(200, { status: updateResult(), scheduler: canInstall() })
      if (url.pathname === '/api/updates') {
        return json(200, {
          current: version, configured: Boolean(updates), repository: source?.repository ?? null,
          canInstall: canInstall(), status: updateResult(),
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
      if (authy && path.startsWith('api/authy/')) {
        const fields = await readForm(request)
        const { name, code, ticket, invitation } = fields
        if (path === 'api/authy/enroll') {
          const authorizedSetup = setupCode && timingSafeEqual(digest(fields.setupCode?.trim() ?? ''), digest(setupCode))
          if (!accounts.initialized() && !authorizedSetup) return json(403, { message: '设置码不正确，请查看服务器启动日志。' })
          return json(200, accounts.enroll(name, invitation, authorizedSetup))
        }
        if (path === 'api/authy/recover') {
          const enrollment = accounts.recovery(name, code?.trim().toLowerCase())
          return enrollment ? json(200, enrollment) : json(401, { message: '用户名或恢复码不正确。' })
        }
        if (path === 'api/authy/login' || path === 'api/authy/confirm') {
          const login = path.endsWith('/login') ? accounts.login(name, code?.trim()) : accounts.confirm(ticket, code?.trim())
          if (!login) return json(401, { message: '动态码无效、已使用或账号不可用。' })
          setupCode = undefined
          const session = accounts.session(login.token)
          response.setHeader('Set-Cookie', setAuthyCookie(login.token, Math.ceil((session.expires - Date.now()) / 1000)))
          return json(200, { ...authySession(session), recoveryCodes: login.recoveryCodes })
        }
        return json(404, { message: 'Not found' })
      }
      if (sshAccess && path === 'api/access/complete') {
        const { proof } = await readForm(request)
        const cookies = sshAccess.complete(cookie(request, sshAccess.flowCookie), proof)
        if (!cookies) return json(403, { message: '登录确认无效或已过期，请重新发起 Cloudflare 登录。' })
        response.setHeader('Set-Cookie', cookies)
        return json(200, {})
      }
      if (path === 'login') {
        if (sshAccess) {
          if (authorized()) return json(200, sshAccess.status(accessCookie))
          const flow = sshAccess.begin(cookie(request, sshAccess.flowCookie))
          if (!flow) return json(429, { message: '当前登录请求过多，请稍后再试。' })
          response.setHeader('Set-Cookie', flow.cookie)
          return json(200, { url: flow.url })
        }
        if (!auth.admin || authy) return json(403, { message: '请使用当前管理入口的登录方式。' })
        if (signedIn(request, auth, subject)) return json(200, sessionStatus(auth))
        const flow = loginFlow(request, auth, subject)
        if (flow) return json(200, { flow: flowStatus(flow) })
        const admin = auth.admin
        if (auth.starting || auth.pending?.expires > Date.now()) {
          return json(409, { message: '已有一个授权正在进行，请使用原浏览器或等待验证码过期。' })
        }
        auth.starting = true
        try {
          auth.pending = { ...await startLogin(admin.clientId), subject, admin }
        } catch (error) {
          return json(502, { message: error instanceof GitHubLoginUnavailable ? '暂时无法连接 GitHub，请稍后重试。' : error.message })
        } finally {
          auth.starting = false
        }
        const age = Math.ceil((auth.pending.expires - Date.now()) / 1000)
        response.setHeader('Set-Cookie', setCookie(flowCookie, auth.pending.key, age))
        return json(200, { flow: flowStatus(auth.pending) })
      }
      if (path === 'complete-login') {
        if (!auth.admin || authy) return json(403, { message: '请使用当前管理入口的登录方式。' })
        const expiredMessage = '验证码已过期，请重新发起 GitHub 登录。'
        if (signedIn(request, auth, subject)) return json(200, sessionStatus(auth))
        const flow = loginFlow(request, auth, subject)
        if (!flow) return json(401, { message: expiredMessage })
        let identity
        try {
          identity = await completeLogin(flow.admin.clientId, flow)
        } catch (error) {
          if (auth.pending !== flow || flow.expires <= Date.now()) return json(401, { message: expiredMessage })
          if (error instanceof GitHubLoginUnavailable) {
            return json(202, { retryAfterMs: Math.max(1000, flow.next - Date.now()), message: error.message })
          }
          auth.pending = undefined
          return json(422, { message: error.message })
        }
        if (auth.pending !== flow || flow.expires <= Date.now() ||
            (verifying && (auth !== candidate?.auth || candidate.expiresAt <= Date.now()))) {
          return json(401, { message: expiredMessage })
        }
        if (identity.wait) return json(202, { retryAfterMs: Math.max(1000, flow.next - Date.now()) })
        auth.pending = undefined
        const expired = setCookie(flowCookie, '', 0)
        response.setHeader('Set-Cookie', expired)
        if (identity.user?.toLowerCase() !== flow.admin.allowedUser.toLowerCase()) {
          return json(403, { message: '该 GitHub 账号没有管理权限或已拒绝授权。' })
        }
        const token = randomBytes(32).toString('base64url')
        try {
          saveSession(auth, token, subject, flow.admin)
          if (verifying) candidate.verified = true
        } catch {
          return json(503, { message: '后台无法保存登录会话，请稍后重试。' })
        }
        response.setHeader('Set-Cookie', [expired, setCookie(cookieName, token, sessionAge)])
        return json(200, sessionStatus(auth))
      }
      if (!authorized()) return json(401, { message: '请先登录管理后台。' })
      if (verifying) return json(403, { message: '请回到本机后台启用公网管理。' })
      if (role !== 'owner' && !['logout', 'api/manage-preview'].includes(path)) {
        return json(403, { message: '此操作需要后台所有者权限。' })
      }
      if (path === 'api/accounts/invite' || path === 'api/accounts/disable') {
        if (!authy) return json(403, { message: '请使用本机所有者账号管理用户。' })
        const { name, ownerCode } = await readForm(request)
        if (!authorized()) return json(401, { message: '登录已失效，请重新登录。' })
        if (path.endsWith('/invite')) return json(200, accounts.invite(authyToken, ownerCode?.trim(), name))
        accounts.disable(authyToken, ownerCode?.trim(), name)
        return json(200, {})
      }
      if (path.startsWith('api/admin-access/')) {
        if (sshAccess || auth !== local || access) return json(403, { message: '当前管理入口不允许启用公网后台。' })
        if (path === 'api/admin-access/import') {
          const { host: name, token, githubUser, githubClientId } = await readForm(request)
          if (remote || inspecting) return json(409, { message: '公网管理已启用或正在读取配置。' })
          candidate = undefined
          inspecting = true
          try {
            const admin = github || githubAdmin({ allowedUser: githubUser?.trim(), clientId: githubClientId?.trim() })
            const inspected = await inspectCloudflare({ host: name ?? '', token: token ?? '', port }, fetchCloudflare)
            if (!authorized()) return json(401, { message: '登录已失效，请重新登录。' })
            const candidateAuth = createAuth(inspected.access, admin)
            candidateAuth.session = undefined
            candidate = { ...inspected, auth: candidateAuth, selection: randomBytes(16).toString('hex') }
            return json(200, publicStatus(auth))
          } catch (error) {
            return json(422, { message: error instanceof RangeError ? error.message : '无法读取 Cloudflare 配置。' })
          } finally {
            inspecting = false
          }
        }
        if (path === 'api/admin-access/enable') {
          const fields = authy ? await readForm(request) : {}
          if (!candidate?.verified || candidate.expiresAt <= Date.now() ||
              candidate.auth.session?.expires <= Date.now()) {
            return json(409, { message: '请先在管理域名完成证书、Cloudflare MFA 和 GitHub 登录验证。' })
          }
          if (authy && fields.selection !== candidate.selection) return json(409, { message: '公网验证配置已变更，请重新检查。' })
          const { host, issuer, audience, email } = candidate.access
          if (authy) accounts.authorizeOwner(authyToken, fields.ownerCode?.trim())
          try {
            if (accounts) accounts.audit(actor, 'enable-public-admin', host, 'requested')
            saveAdminSettings(directory, 'admin-public-access', { host, team: new URL(issuer).hostname, audience, email,
              ...(!github ? { github: candidate.auth.admin } : {}) })
          } catch {
            return json(503, { message: '无法保存公网管理配置。' })
          }
          remote = candidate.auth
          candidate = undefined
          return json(200, publicStatus(auth))
        }
        if (path === 'api/admin-access/cancel') {
          if (inspecting) return json(409, { message: '请等待配置读取完成。' })
          candidate = undefined
          return json(200, publicStatus(auth))
        }
      }
      if (path === 'logout') {
        if (sshAccess) {
          response.setHeader('Set-Cookie', sshAccess.logout(cookie(request, sshAccess.flowCookie)))
          return json(200, {})
        }
        if (authy) {
          accounts.logout(authyToken)
          response.setHeader('Set-Cookie', setAuthyCookie('', 0))
          return json(200, {})
        }
        try {
          rmSync(auth.sessionFile, { force: true })
        } catch {
          return json(503, { message: '后台无法清除登录会话，请稍后重试。' })
        }
        auth.session = undefined
        response.setHeader('Set-Cookie', setCookie(cookieName, '', 0))
        return json(200, {})
      }
      if (path === 'api/updates/source') {
        if (updateResult()?.phase === 'running') return json(409, { message: '版本更新正在运行。' })
        const { repository, ownerCode } = await readForm(request)
        if (typeof repository !== 'string') return json(400, { message: '请填写 GitHub 仓库 OWNER/REPO。' })
        if (!authorized()) return json(401, { message: '登录已失效，请重新登录。' })
        if (authy) accounts.authorizeOwner(authyToken, ownerCode?.trim())
        try {
          if (accounts) accounts.audit(actor, 'update-release-source', '', 'requested')
          saveReleaseSource(directory, repository)
          source = configuredReleaseSource(directory)
          updates = source && githubReleases(source)
          candidates.clear()
          stableCheck = undefined
          return json(200, { repository: source?.repository ?? '', fallback: environmentSource?.repository ?? '' })
        } catch (error) {
          if (error instanceof RangeError) return json(400, { message: error.message })
          return json(500, { message: '无法保存更新源。' })
        }
      }
      if (path === 'api/updates/check-preview' || path === 'api/updates/install') {
        if (!updates) return json(409, { message: '请先为服务配置发布仓库。' })
        if (path.endsWith('check-preview')) {
          try {
            return json(200, await checkUpdates('preview'))
          } catch (error) {
            return json(502, { message: error.message })
          }
        }
        const { channel, selection, ownerCode } = await readForm(request)
        const available = candidates.get(channel)
        if (!canInstall() || !available?.installable || available.selection !== selection) {
          return json(409, { message: '候选版本已失效，或后台未以支持更新的方式启动。' })
        }
        if (busy || updateResult()?.phase === 'running') return json(409, { message: '已有后台任务正在运行。' })
        if (!authorized()) return json(401, { message: '登录已失效，请重新登录。' })
        if (authy) accounts.authorizeOwner(authyToken, ownerCode?.trim())
        if (accounts) accounts.audit(actor, 'install-version', available.candidate.tag, 'requested')
        submittedAt = Date.now()
        process.send({ install: { ...available.candidate, repository: source.repository } })
        return json(202, { busy: true })
      }
      if (!path.startsWith('api/') || !routes.has(path.slice(4))) return json(404, { message: 'Not found' })
      const { ownerCode, ...fields } = await readForm(request)
      const permanentDeletion = path === 'api/manage-preview' && fields.operation === 'delete'
      if (permanentDeletion && role !== 'owner') return json(403, { message: '永久删除需要后台所有者权限。' })
      if (busy || updateResult()?.phase === 'running') return json(409, { message: '后台任务正在运行，请稍后重试。' })
      if (!authorized()) return json(401, { message: '登录已失效，请重新登录。' })
      if (permanentDeletion && authy) accounts.authorizeOwner(authyToken, ownerCode?.trim())
      startJob(path.slice(4), fields, actor)
      return json(202, { busy: true })
    } catch (error) {
      if (error instanceof AccountError) return json(error.status, { message: error.message })
      return json(400, { message: '无法处理请求，请检查输入后重试。' })
    }
  })

  const sampler = setInterval(resources.sample, 2000)
  sampler.unref()
  server.once('close', () => {
    clearInterval(sampler)
    accounts?.close()
  })
  server.on('error', (error) => {
    console.error(`管理后台启动失败：${error.message}`)
    process.exitCode = 1
  })
  const listenAdmin = () => server.listen(port, '127.0.0.1', () => {
    const closeDomains = serveRepositoryDomains(directory, certificateEmail)
    server.once('close', closeDomains)
    console.log('管理后台 ' + (access ? remote.origin : local.origin))
    if (setupCode) onSetupCode(setupCode)
  })
  if (sshAccess) {
    sshAccess.callback.on('error', (error) => server.emit('error', error))
    server.on('error', () => sshAccess.callback.close())
    server.once('close', () => sshAccess.callback.close())
    sshAccess.callback.listen(accessLogin.port, '127.0.0.1', listenAdmin)
  } else {
    listenAdmin()
  }
  return server
}

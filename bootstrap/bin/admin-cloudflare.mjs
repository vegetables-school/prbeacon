import { X509Certificate } from 'node:crypto'
import { hostname } from './config.mjs'
import { importedAccess } from './admin-setup.mjs'

const api = 'https://api.cloudflare.com/client/v4'
const cloudId = /^[a-f0-9]{32}$/
const tunnelId = /^([a-f0-9-]{36})\.cfargotunnel\.com\.?$/
const candidateAge = 15 * 60 * 1000

function only(values, select, error) {
  const matches = values.filter(select)
  if (matches.length !== 1) throw new RangeError(error)
  return matches[0]
}

function enforce(condition, message) {
  if (!condition) throw new RangeError(message)
}

function certificateFingerprint(rules, host) {
  const prefix = '(http.hosteq"' + host + '"and(notcf.tls_client_auth.cert_verifiedorcf.tls_client_auth.cert_revokedornot(lower(cf.tls_client_auth.cert_fingerprint_sha256)in{'
  const suffix = '})))'
  for (const rule of rules) {
    if (rule.enabled !== true) continue
    if (rule.action === 'skip') break
    if (rule.action !== 'block') continue
    const expression = rule.expression?.replace(/"[^"]*"|\s+/g, (part) => part.startsWith('"') ? part : '') ?? ''
    if (!expression.startsWith(prefix) || !expression.endsWith(suffix)) continue
    const list = expression.slice(prefix.length, -suffix.length)
    if (!/^(?:"(?:[a-f0-9]{64}|(?:[a-f0-9]{2}:){31}[a-f0-9]{2})")+$/.test(list)) continue
    const fingerprints = new Set(list.replaceAll(':', '').match(/[a-f0-9]{64}/g))
    if (fingerprints.size === 1) return [...fingerprints][0]
  }
  throw new RangeError('未找到对此管理域名启用的证书阻止规则。规则必须拒绝无效、已吊销或指纹不匹配的证书。')
}

function exactAdminPolicy(policy) {
  const rule = policy.include?.[0]
  return policy.decision === 'allow' && policy.include?.length === 1 &&
    !policy.require?.length && !policy.exclude?.length &&
    rule && Object.keys(rule).length === 1 && typeof rule.email?.email === 'string'
}

export async function inspectCloudflare({ host: input, token, port }, request = fetch) {
  let host
  try {
    host = hostname(input.trim().toLowerCase())
  } catch {
    throw new RangeError('请输入完整管理主机名，省略协议和路径。')
  }
  enforce(/^[A-Za-z0-9_-]{10,256}$/.test(token), '请输入有效的 Cloudflare 只读 API Token。')
  const deadline = AbortSignal.timeout(25000)
  async function read(path, label, allowMissing = false) {
    let response, payload
    try {
      response = await request(api + path, {
        method: 'GET', headers: { Authorization: 'Bearer ' + token }, redirect: 'error', signal: deadline,
      })
      if (allowMissing && response.status === 404) return { result: { rules: [] } }
      payload = await response.json()
    } catch {
      throw new RangeError('无法读取 Cloudflare ' + label + '，请检查网络后重试。')
    }
    enforce(response.ok && payload.success === true, '无法读取 Cloudflare ' + label + '，请核对 Token 的读取权限。')
    return payload
  }
  async function list(path, label, firstQuery = '') {
    const rows = []
    const separator = firstQuery ? '&' : '?'
    for (let page = 1; page <= 10; page++) {
      const payload = await read(path + firstQuery + separator + 'page=' + page + '&per_page=25', label)
      enforce(Array.isArray(payload.result), 'Cloudflare 返回的' + label + '无法读取。')
      rows.push(...payload.result)
      const pages = payload.result_info?.total_pages
      const count = payload.result_info?.total_count
      if (Number.isInteger(pages) ? page >= pages
        : Number.isInteger(count) ? rows.length >= count : payload.result.length < 25) return rows
    }
    throw new RangeError('Cloudflare ' + label + '超过向导可核对的范围。')
  }
  let zone
  const labels = host.split('.')
  for (let index = 0; index < labels.length - 1; index++) {
    const name = labels.slice(index).join('.')
    const { result } = await read('/zones?name=' + encodeURIComponent(name), 'Zone')
    zone = result.find((value) => value.name === name && value.status === 'active')
    if (zone) break
  }
  enforce(zone && cloudId.test(zone.id) && cloudId.test(zone.account?.id), '没有找到已激活的 Cloudflare Zone。')
  const zonePath = '/zones/' + zone.id
  const accountPath = '/accounts/' + zone.account.id
  const [org, apps, dns, certificates, associations, ruleset, accountRules] = await Promise.all([
    read(accountPath + '/access/organizations', 'Access 团队'),
    list(accountPath + '/access/apps', 'Access 应用'),
    list(zonePath + '/dns_records', 'DNS 记录', '?name=' + encodeURIComponent(host)),
    list(zonePath + '/client_certificates', '客户端证书'),
    read(zonePath + '/certificate_authorities/hostname_associations', 'mTLS 主机名'),
    read(zonePath + '/rulesets/phases/http_request_firewall_custom/entrypoint', '自定义 WAF 规则'),
    read(accountPath + '/rulesets/phases/http_request_firewall_custom/entrypoint', '账户级 WAF 规则', true),
  ])
  const coversHost = (value) => value === host || value === host + '/'
  const app = only(apps, (item) => item.type === 'self_hosted' && (item.destinations?.length
    ? item.destinations.some((destination) => destination.type === 'public' && coversHost(destination.uri) && !destination.overrides?.length)
    : [item.domain, ...(item.self_hosted_domains ?? [])].some(coversHost)),
    '未找到唯一覆盖此管理域名所有路径、且没有路径覆盖项的自托管 Access 应用。')
  enforce(cloudId.test(app.id), 'Cloudflare 返回了无效的 Access 应用 ID。')
  const policies = await list(accountPath + '/access/apps/' + app.id + '/policies', 'Access 策略')
  const policy = only(policies, exactAdminPolicy, 'Access 应用必须包含唯一的管理员邮箱允许策略。')
  enforce(policies.every((entry) => entry === policy || entry.decision === 'deny'), 'Access 应用包含额外的允许或绕过策略。')
  const mfa = policy.mfa_config ?? app.mfa_config
  enforce(mfa?.mfa_disabled !== true && mfa?.allowed_authenticators?.length === 1 &&
    mfa.allowed_authenticators[0] === 'totp' && /^\d+[mh]$/.test(mfa.session_duration ?? ''),
    '此 Access 应用必须明确要求身份验证器 TOTP。')
  const access = importedAccess({ host, team: org.result.auth_domain, audience: app.aud, email: policy.include[0].email.email })
  enforce(associations.result.hostnames?.includes(host), '此管理域名没有关联客户端证书 CA。')
  enforce((accountRules.result.rules ?? []).every((rule) => rule.enabled !== true || rule.action !== 'skip'),
    '账户级 WAF 有跳过规则，向导无法确认客户端证书拦截会执行。')
  const fingerprint = certificateFingerprint(ruleset.result.rules ?? [], host)
  const cert = only(certificates, (entry) => {
    if (entry.status !== 'active') return false
    try {
      const parsed = new X509Certificate(entry.certificate)
      return parsed.fingerprint256.replaceAll(':', '').toLowerCase() === fingerprint &&
        Date.parse(parsed.validFrom) <= Date.now() && Date.parse(parsed.validTo) > Date.now()
    } catch {
      return false
    }
  }, '证书拦截规则中的指纹未匹配任何当前有效的客户端证书。')
  const record = only(dns, (entry) => entry.name === host && entry.type === 'CNAME' && entry.proxied === true &&
    tunnelId.test(entry.content), '管理域名必须通过代理 CNAME 指向 Cloudflare Tunnel。')
  const id = tunnelId.exec(record.content)[1]
  const tunnel = await read(accountPath + '/cfd_tunnel/' + id + '/configurations', 'Tunnel 路由')
  const routes = tunnel.result.config?.ingress ?? []
  const route = only(routes, (entry) => entry.hostname === host && !entry.path, 'Tunnel 中必须存在此主机名的独立路由。')
  const team = new URL(access.issuer).hostname.split('.')[0]
  const origin = route.originRequest
  const guarded = origin?.access ?? tunnel.result.config?.originRequest?.access
  enforce(route.service === 'http://127.0.0.1:' + port && (!origin?.httpHostHeader || origin.httpHostHeader === host) &&
    guarded?.required === true && guarded.teamName === team &&
    guarded.audTag?.length === 1 && guarded.audTag[0] === access.audience,
    'Tunnel 路由必须指向本机后台端口，并启用对应应用的 Protect with Access。')
  const matching = (entry) => !entry.hostname || entry.hostname === host ||
    (entry.hostname.startsWith('*.') && host.endsWith(entry.hostname.slice(1)))
  enforce(routes.find(matching) === route, '管理域名路由前存在可能拦截请求的通配路由。')
  return {
    access, expiresAt: Date.now() + candidateAge,
    summary: { host, email: access.email, application: app.name, sessionDuration: policy.session_duration || app.session_duration,
      mfaDuration: mfa.session_duration, certificateExpiresAt: new X509Certificate(cert.certificate).validToDate.toISOString() },
  }
}

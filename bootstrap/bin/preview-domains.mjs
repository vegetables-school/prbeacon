import { workerCertificates } from './worker-certificates.mjs'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { hostname, stat } from './config.mjs'

const domainLimit = 100
const requestLimit = 100_000
const hour = 3_600_000
const day = 24 * hour
const id = /^[a-f0-9]{32}$/
const bindingId = /^[a-f0-9]{32}(?:[a-f0-9]{8})?$/
const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const queues = new Map()

// One account/zone mutation at a time, including reclamation. HTTPS waits
// happen outside the queue so one slow certificate cannot block other sites.
async function serialized(key, fn) {
  const task = (queues.get(key) || Promise.resolve()).catch(() => {}).then(fn)
  queues.set(key, task)
  try { return await task } finally { if (queues.get(key) === task) queues.delete(key) }
}

export function workerSettings(env = process.env) {
  const { PRBEACON_WORKER_ACCOUNT_ID: account, PRBEACON_WORKER_SERVICE: service,
    PRBEACON_WORKER_SECRET: secret } = env
  if (!account && !service && !secret) return null
  if (!id.test(account || '') || !label.test(service || '') || !/^[a-f0-9]{64}$/.test(secret || '') ||
      !env.PRBEACON_PREVIEW_TUNNEL_ID) throw new Error('请检查 Workers 账户、服务名、回源密钥和 Tunnel 配置。')
  return { account, service }
}

function ledger(root, fn) {
  const dir = join(root, '.local')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(join(dir, 'worker-domains.sqlite'))
  try {
    db.exec(`PRAGMA busy_timeout=2000;
      CREATE TABLE IF NOT EXISTS bindings (
        host TEXT PRIMARY KEY, scope TEXT, resource TEXT UNIQUE, owner TEXT, touched INTEGER);
      CREATE TABLE IF NOT EXISTS worker_certificates (
        scope TEXT, host TEXT, owner TEXT, resource TEXT, cert TEXT, released INTEGER, checked INTEGER,
        PRIMARY KEY(scope, host));
      CREATE TABLE IF NOT EXISTS certificate_usage (
        scope TEXT PRIMARY KEY, used INTEGER, allocated INTEGER, residual INTEGER, checked INTEGER);
      CREATE TABLE IF NOT EXISTS usage (scope TEXT PRIMARY KEY, domains INTEGER, requests INTEGER, checked INTEGER, sampled INTEGER);`)
    return fn(db)
  } finally { db.close() }
}

function scope({ account, zone, service }) { return [account, zone, service].join('/') }

export function usageStatus(root, cfg, now = Date.now()) {
  const row = ledger(root, db => db.prepare(`
    SELECT u.*, c.used, c.allocated, c.residual, c.checked AS audited
    FROM usage u LEFT JOIN certificate_usage c USING(scope) WHERE u.scope=?`).get(scope(cfg)))
  const audited = row?.audited != null && now - row.audited < 2 * hour
  const fresh = row && now - row.checked < 2 * hour
  const domains = fresh ? row.domains : null
  const requests = row && now - row.sampled < 2 * hour &&
    Math.floor(row.sampled / day) === Math.floor(now / day) ? row.requests : null
  return { service: cfg.service, domains, requests, checked: row?.checked, domainLimit, requestLimit,
    certificateUsed: audited ? row.used : null, certificateLimit: audited ? row.allocated : null,
    certificateWarning: audited && row.allocated > 0 && row.used >= row.allocated * 0.8,
    residualCertificates: audited ? row.residual : null,
    domainWarning: domains >= domainLimit * 0.8, requestWarning: requests >= requestLimit * 0.8 }
}

async function dailyRequests(api, account, now) {
  const start = new Date(now).toISOString().slice(0, 10) + 'T00:00:00Z'
  const result = await api('graphql', {
    query: `query Usage($account: String!, $start: Time!, $end: Time!) {
      viewer { accounts(filter: {accountTag: $account}) {
        workersInvocationsAdaptive(limit: 1, filter: {datetime_geq: $start, datetime_lt: $end}) {
          sum { requests }
        }
      } }
    }`,
    variables: { account, start, end: new Date(now).toISOString() },
  })
  const rows = result?.viewer?.accounts?.[0]?.workersInvocationsAdaptive
  const count = rows?.[0]?.sum?.requests
  return Number.isSafeInteger(count) && count >= 0 ? count : null
}

// Read only the publisher's catalog. Never give the publisher access to the
// resource IDs or credentials that authorize removal of an edge binding.
function eligible(root, row, now) {
  // A new deployment can reuse the binding before its catalog write commits.
  if (now - row.touched < day) return false
  const [repo, key] = row.owner.split('/')
  // The filesystem pointer is authoritative during an interrupted promotion.
  if (stat(join(root, 'state/public', repo, key, 'current'))) return false
  const path = join(root, 'state/public/.preview-catalog/metadata.sqlite')
  if (!stat(path)?.isFile()) return false
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='deployment_jobs'").get() &&
        db.prepare("SELECT 1 FROM deployment_jobs WHERE host=? AND phase!='ready' AND created>?").get(row.host, (now - day) / 1000)) return false
    const manual = repo === 'manual'
    const data = manual
      ? db.prepare('SELECT record,pending FROM manual_sites WHERE slug=?').get(key)
      : db.prepare("SELECT record FROM preview_records WHERE repository_id=? AND pr=? AND entry=''").get(repo, key)
    if (data?.pending) return false
    if (!data) return true
    const record = JSON.parse(data.record)
    if ((manual ? record.host : record.previewHost) !== row.host) return false
    if (record.deletedAt) return Date.parse(record.deletedAt) <= now - day
    if (!record.unpublishedAt || manual) return false
    const offline = Date.parse(record.unpublishedAt)
    const since = record.unpublishedReason ? offline : Math.max(offline, Date.parse(record.expiresAt))
    return since <= now - day
  } finally { db.close() }
}

export function domainManager(root, cfg, api, { request = fetch, clock = Date.now } = {}) {
  const { zone, account, service, domain } = cfg
  if (!id.test(zone) || !id.test(account) || !label.test(service || '')) throw new Error('Workers 域名配置无效。')
  const key = scope(cfg)
  const certificates = cfg.certificateRequest && workerCertificates(zone, cfg.certificateRequest)
  const endpoint = `accounts/${account}/workers/domains`
  const list = async () => {
    const result = await api(endpoint + '?zone_id=' + zone)
    if (!Array.isArray(result) || result.some(item => !item.zone_id || !item.hostname)) throw new Error('无法核实域名额度。')
    return result.filter(item => item.zone_id === zone)
  }
  const own = (item, row) => item && row && row.scope === key && item.id === row.resource &&
    item.hostname === row.host && item.zone_id === zone && item.service === service && item.environment === 'production'
  const saveCount = count => ledger(root, db => db.prepare(`
    INSERT INTO usage (scope, domains, checked) VALUES (?,?,?)
    ON CONFLICT(scope) DO UPDATE SET domains=excluded.domains, checked=excluded.checked
  `).run(key, count, clock()))

  async function ensureDomain(host, owner) {
    const [address, group, ...rest] = hostname(host).split('.')
    const direct = host === address + '.' + domain
    const manualOwner = 'manual/' + (direct ? address : group + '.' + address)
    const prOwner = !direct && /^[1-9]\d{0,19}\/[1-9]\d{0,9}$/.test(owner)
    if (owner !== manualOwner && !prOwner) {
      throw new Error('无效的域名归属。')
    }
    if ((!direct && (rest.join('.') !== domain || !label.test(group))) || !label.test(address) ||
        ['admin', 'upload', 'preview', 'login', 'www', 'api', 'prbeacon-origin'].includes(direct ? address : group) || address === 'prbeacon-edge-check') {
      throw new Error('不允许绑定该预览域名。')
    }
    await serialized(account, async () => {
      const row = ledger(root, db => db.prepare('SELECT * FROM bindings WHERE host=?').get(host))
      const all = await list()
      saveCount(all.length)
      const current = all.find(item => item.hostname === host)
      if (row && (row.owner !== owner || row.scope !== key)) throw new Error('该域名已由其他站点占用。')
      if (current && !own(current, row)) throw new Error('已有域名不属于本服务，未修改。')
      if (!current) {
        if (all.length >= domainLimit) throw new Error('Workers 域名额度已满，无法新建站点。')
        const dns = await api(`zones/${zone}/dns_records?name=${encodeURIComponent(host)}`)
        if (!Array.isArray(dns) || dns.length) throw new Error('已有同名 DNS，未覆盖。')
        const item = await api(endpoint, { zone_id: zone, hostname: host, service, environment: 'production' }, 'PUT')
        if (typeof item?.id !== 'string' || !bindingId.test(item.id) || !own(item, { resource: item.id, host, scope: key })) throw new Error('无法核实 Workers 绑定。')
        ledger(root, db => db.prepare(`INSERT INTO bindings VALUES (?,?,?,?,?)
          ON CONFLICT(host) DO UPDATE SET resource=excluded.resource,touched=excluded.touched`).run(host, key, item.id, owner, clock()))
        ledger(root, db => db.prepare('DELETE FROM worker_certificates WHERE host=?').run(host))
        saveCount(all.length + 1)
      } else {
        ledger(root, db => db.prepare('UPDATE bindings SET touched=? WHERE host=?').run(clock(), host))
      }
    })
    return ready(host, owner)
  }

  async function ready(host, owner) {
    const row = ledger(root, db => db.prepare('SELECT * FROM bindings WHERE host=?').get(host))
    if (!row || row.scope !== key || row.owner !== owner) return false
    try {
      const response = await request(`https://${host}/.well-known/prbeacon-edge`, {
        method: 'HEAD', redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(4000),
      })
      return response.status === 204 && response.headers.has('cf-ray') &&
        response.headers.get('x-prbeacon-worker') === host
    } catch { return false }
  }

  async function refreshUsage() {
    const sampled = clock()
    const requests = await dailyRequests(api, account, sampled).catch(() => null)
    const all = await serialized(account, async () => {
      const all = await list()
      ledger(root, db => db.prepare('INSERT OR REPLACE INTO usage VALUES (?,?,?,?,?)')
        .run(key, all.length, requests, clock(), sampled))
      return all
    })
    if (certificates) {
      // A missing SSL permission must never block domain reconciliation.
      const report = await inspectCertificates(all).catch(() => null)
      ledger(root, db => db.prepare('INSERT OR REPLACE INTO certificate_usage VALUES (?,?,?,?,?)')
        .run(key, report?.quota.used ?? null, report?.quota.allocated ?? null,
          report?.candidates.length ?? null, clock()))
    }
    return all
  }

  // Recheck the release and binding inside the same queue as new registrations.
  async function reclaim(row) {
    return serialized(account, async () => {
      const current = ledger(root, db => db.prepare('SELECT * FROM bindings WHERE host=?').get(row.host))
      if (current?.resource !== row.resource || current.scope !== key || !bindingId.test(current.resource)) return false
      if (!eligible(root, current, clock())) return false
      const path = endpoint + '/' + current.resource
      const live = await api(path)
      if (!own(live, current) || !eligible(root, current, clock())) return false
      await api(path, undefined, 'DELETE')
      ledger(root, db => {
        if (certificates && live.cert_id) {
          db.prepare(`INSERT OR REPLACE INTO worker_certificates
            (scope,host,owner,resource,cert,released) VALUES (?,?,?,?,?,?)`)
            .run(key, row.host, row.owner, row.resource, live.cert_id, clock())
        }
        db.prepare('DELETE FROM bindings WHERE host=? AND resource=?').run(row.host, row.resource)
        db.prepare('UPDATE usage SET domains=max(0,domains-1) WHERE scope=?').run(key)
      })
      return true
    })
  }

  function inspectCertificates(domains) {
    const released = ledger(root, db => db.prepare(
      'SELECT host,cert FROM worker_certificates WHERE scope=? AND released IS NOT NULL'
    ).all(key))
    return certificates.report(domains, released)
  }

  async function auditCertificates() {
    if (!certificates) throw new Error('请在 audit 模式下执行。')
    return inspectCertificates(await list())
  }

  async function reconcile() {
    const all = await refreshUsage()
    const rows = ledger(root, db => db.prepare('SELECT * FROM bindings WHERE scope=?').all(key))
    let failed = 0
    for (const row of rows) {
      if (!own(all.find(item => item.hostname === row.host), row)) continue
      try { await reclaim(row) } catch { failed++ }
    }
    if (failed) throw new Error(`${failed} 个 Workers 绑定无法确认或回收，将在下次同步时重试。`)
  }
  return { ensureDomain, ready, reconcile, refreshUsage, auditCertificates }
}

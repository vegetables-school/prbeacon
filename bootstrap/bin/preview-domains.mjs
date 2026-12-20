import { usesCertificate, workerCertificates } from './worker-certificates.mjs'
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
      CREATE TABLE IF NOT EXISTS usage (scope TEXT PRIMARY KEY, domains INTEGER, requests INTEGER, checked INTEGER, sampled INTEGER);`)
    return fn(db)
  } finally { db.close() }
}

function scope({ account, zone, service }) { return [account, zone, service].join('/') }

export function usageStatus(root, cfg, now = Date.now()) {
  const row = ledger(root, db => db.prepare('SELECT * FROM usage WHERE scope=?').get(scope(cfg)))
  const fresh = row && now - row.checked < 2 * hour
  const domains = fresh ? row.domains : null
  const requests = row && now - row.sampled < 2 * hour &&
    Math.floor(row.sampled / day) === Math.floor(now / day) ? row.requests : null
  return { service: cfg.service, domains, requests, checked: row?.checked, domainLimit, requestLimit,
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
function eligible(root, row, now, deletedSite) {
  if (!deletedSite && now - row.touched < hour) return false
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
    if (!data) return !deletedSite && now - row.touched >= day
    const record = JSON.parse(data.record)
    if ((manual ? record.host : record.previewHost) !== row.host) return false
    if (deletedSite) return manual && record.deletedAt && record.release === deletedSite.release
    return Boolean(record.deletedAt || (record.unpublishedAt &&
      (record.unpublishedReason || Date.parse(record.expiresAt) <= now)))
  } finally { db.close() }
}

export function domainManager(root, cfg, api, { request = fetch, clock = Date.now } = {}) {
  const { zone, account, service, domain } = cfg
  if (!id.test(zone) || !id.test(account) || !label.test(service || '')) throw new Error('Workers 域名配置无效。')
  const key = scope(cfg)
  const certificates = cfg.certificateRequest && workerCertificates(cfg, cfg.certificateRequest, clock)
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

  async function ensureDomain(host, owner, { recycle = false } = {}) {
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
      if (recycle && current) throw new Error('旧域名尚未回收，请等待自动重试后再创建。')
      if (!current) {
        if (all.length >= domainLimit) throw new Error('Workers 域名额度已满，无法新建站点。')
        const dns = await api(`zones/${zone}/dns_records?name=${encodeURIComponent(host)}`)
        if (!Array.isArray(dns) || dns.length) throw new Error('已有同名 DNS，未覆盖。')
        // Fail closed for cleanup without making uploads depend on SSL permissions.
        const vacant = certificates && await certificates.vacant(host).catch(() => false)
        const item = await api(endpoint, { zone_id: zone, hostname: host, service, environment: 'production' }, 'PUT')
        if (typeof item?.id !== 'string' || !bindingId.test(item.id) || !own(item, { resource: item.id, host, scope: key })) throw new Error('无法核实 Workers 绑定。')
        ledger(root, db => db.prepare(`INSERT INTO bindings VALUES (?,?,?,?,?)
          ON CONFLICT(host) DO UPDATE SET resource=excluded.resource,touched=excluded.touched`).run(host, key, item.id, owner, clock()))
        ledger(root, db => db.prepare('DELETE FROM worker_certificates WHERE host=?').run(host))
        if (vacant) {
          const issued = item.cert_id ? item : await api(endpoint + '/' + item.id).catch(() => null)
          if (own(issued, { resource: item.id, host, scope: key }) && issued.cert_id) {
            ledger(root, db => db.prepare('INSERT INTO worker_certificates VALUES (?,?,?,?,?,NULL,NULL)')
              .run(key, host, owner, item.id, issued.cert_id))
          }
        }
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
    return serialized(account, async () => {
      const all = await list()
      ledger(root, db => db.prepare('INSERT OR REPLACE INTO usage VALUES (?,?,?,?,?)')
        .run(key, all.length, requests, clock(), sampled))
      return all
    })
  }

  // Recheck the release and binding inside the same queue as new registrations.
  async function reclaim(row, deletedSite) {
    return serialized(account, async () => {
      const current = ledger(root, db => db.prepare('SELECT * FROM bindings WHERE host=?').get(row.host))
      if (current?.resource !== row.resource || current.scope !== key || !bindingId.test(current.resource)) return false
      if (!eligible(root, current, clock(), deletedSite)) return false
      const path = endpoint + '/' + current.resource
      const live = await api(path)
      if (!own(live, current) || !eligible(root, current, clock(), deletedSite)) return false
      await api(path, undefined, 'DELETE')
      ledger(root, db => {
        db.prepare(`UPDATE worker_certificates SET released=? WHERE scope=? AND host=?
          AND resource=? AND cert=? AND released IS NULL`).run(clock(), key, row.host, row.resource, live.cert_id ?? null)
        db.prepare('DELETE FROM bindings WHERE host=? AND resource=?').run(row.host, row.resource)
        db.prepare('UPDATE usage SET domains=max(0,domains-1) WHERE scope=?').run(key)
      })
      return true
    })
  }

  async function releaseManual(site) {
    const row = ledger(root, db => db.prepare('SELECT * FROM bindings WHERE host=?').get(site.host))
    if (!row || row.owner !== 'manual/' + site.slug || !site.release || !site.deletedAt) return false
    return reclaim(row, site)
  }

  async function sweepCertificates(report) {
    if (!certificates) return
    const due = ledger(root, db => db.prepare(`SELECT * FROM worker_certificates
      WHERE scope=? AND released<=? ORDER BY checked, released LIMIT ?`).all(key, clock() - day, report ? -1 : 10))
    for (const row of due) {
      await serialized(account, async () => {
        const { host, cert } = row
        if (!report) ledger(root, db => db.prepare('UPDATE worker_certificates SET checked=? WHERE scope=? AND host=? AND resource=?')
          .run(clock(), key, host, row.resource))
        const inUse = name => !name || name !== name.toLowerCase() || name.endsWith('.') ||
          name === host || name.endsWith('.' + host)
        const reserved = () => ledger(root, db =>
          !db.prepare('SELECT 1 FROM worker_certificates WHERE scope=? AND host=? AND resource=? AND released=?')
            .get(key, host, row.resource, row.released) ||
          db.prepare('SELECT host FROM bindings').all().some(b => inUse(b.host)))
        if (reserved() || !eligible(root, { ...row, touched: row.released }, clock())) return
        const pack = await certificates.candidate(host, cert)
        if (!pack) return
        const records = await api('zones/' + zone + '/dns_records?per_page=500')
        if (!Array.isArray(records) || records.some(r => !r.name || inUse(r.name) ||
          (r.name.startsWith('*.') && host.endsWith(r.name.slice(1))))) return
        const current = await list()
        if (current.some(b => inUse(b.hostname) || usesCertificate(pack, b.cert_id))) return
        if (reserved() || !eligible(root, { ...row, touched: row.released }, clock())) return
        if (report) return report.push(host)
        if (cfg.deleteCertificates !== true) {
          console.info('证书回收演练，未删除：%s', host)
          return
        }
        if (await certificates.remove(pack, host, cert)) {
          ledger(root, db => db.prepare('DELETE FROM worker_certificates WHERE scope=? AND host=? AND resource=?')
            .run(key, host, row.resource))
          console.info('已回收独立预览证书：%s', host)
        }
      })
    }
  }

  // Operator-initiated audit must never call reconcile(), which detaches domains.
  async function auditCertificates() {
    if (!certificates || cfg.deleteCertificates !== false) throw new Error('请在 audit 模式下执行。')
    const report = await certificates.report(await list())
    const candidates = []
    await sweepCertificates(candidates)
    return { ...report, candidates }
  }

  async function reconcile() {
    const all = await refreshUsage()
    const rows = ledger(root, db => db.prepare('SELECT * FROM bindings WHERE scope=?').all(key))
    let failed = 0
    for (const row of rows) {
      if (!own(all.find(item => item.hostname === row.host), row)) continue
      try { await reclaim(row) } catch { failed++ }
    }
    await sweepCertificates()
    if (failed) throw new Error(`${failed} 个 Workers 绑定无法确认或回收，将在下次同步时重试。`)
  }
  return { ensureDomain, ready, reconcile, refreshUsage, releaseManual, auditCertificates }
}

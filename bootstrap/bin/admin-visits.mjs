import { constants } from 'node:fs'
import { open, readdir, readlink } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const logName = /^preview-visits(?:-[0-9TZ._+-]+)?\.json$/
const repositoryId = /^[1-9]\d{0,19}$/
const prNumber = /^[1-9]\d{0,9}$/
const visitHost = /^pr-([1-9]\d{0,9})-r([1-9]\d{0,19})\./i
const namedHost = /^([a-z0-9][a-z0-9-]{0,61}[a-z0-9])\./i
const routeTarget = /^\.\.\/([1-9]\d{0,19})\/([1-9]\d{0,9})$/
const hour = 3600
const day = 24 * hour
const logBytes = 5 * 1024 ** 2

function pageVisit(line, since, until) {
  if (line.length > 8192) return null
  let record
  try { record = JSON.parse(line) } catch { return null }
  const host = record?.visit_host
  if (typeof host !== 'string' || typeof record.ts !== 'number' || record.ts < since || record.ts > until ||
      typeof record.visit_page !== 'string' || record.visit_page.length > 1024 ||
      !record.visit_page.startsWith('/') || /[?\x00-\x1f]/.test(record.visit_page)) return null
  const page = record.visit_page.replace(/\/index\.html$/i, '/')
  const hasHtmlType = typeof record.visit_type === 'string' && /^text\/html(?:;|$)/i.test(record.visit_type)
  const isHtmlRevalidation = record.status === 304 &&
    (hasHtmlType || ((!record.visit_type || record.visit_type === '<nil>') && /(?:\/|\.html?)$/i.test(page)))
  return (record.status === 200 && hasHtmlType) || isHtmlRevalidation
    ? { host, page, timestamp: record.ts } : null
}

async function visitSource(directory, host, routes) {
  const legacy = visitHost.exec(host)
  if (legacy) return { repository: legacy[2], pr: legacy[1] }
  const name = host.toLowerCase()
  const legacyLabel = namedHost.exec(name)?.[1]
  const label = name.split('.')[1] === 'preview' ? legacyLabel :
    /^(?:[a-z0-9-]{1,63}\.){2,}[a-z0-9-]{1,63}$/.test(name) ? name : null
  if (!label) return null
  if (!routes.has(label)) {
    let source = null
    try {
      const target = await readlink(join(directory, 'state', 'public', '.hosts', label))
      const match = routeTarget.exec(target)
      if (match) source = { repository: match[1], pr: match[2] }
    } catch (error) {
      if (!['ENOENT', 'EINVAL'].includes(error.code)) throw error
    }
    routes.set(label, source)
  }
  return routes.get(label)
}

async function scanVisits(directory, since, until, collect) {
  const root = join(directory, 'state', 'visits')
  let files
  try {
    files = (await readdir(root, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && logName.test(entry.name))
      .map((entry) => entry.name).sort().reverse().slice(0, 7)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    files = []
  }

  const seen = new Set()
  const routes = new Map()
  for (const file of files) {
    const path = join(root, file)
    let handle
    try {
      handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
      const info = await handle.stat()
      if (!info.isFile() || !info.size || info.mtimeMs < since * 1000) continue
      const identity = `${info.dev}:${info.ino}`
      if (seen.has(identity)) continue
      seen.add(identity)
      const stream = handle.createReadStream({ end: Math.min(info.size, logBytes) - 1, autoClose: false })
      for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
        const visit = pageVisit(line, since, until)
        if (!visit) continue
        const source = await visitSource(directory, visit.host, routes)
        if (source) collect({ ...visit, ...source })
      }
    } catch (error) {
      if (!['ENOENT', 'ELOOP'].includes(error.code)) throw error
    } finally {
      await handle?.close()
    }
  }
  return files.length > 0
}

export async function previewVisits(directory, target, now = Date.now()) {
  const [repository, pr, extra] = (target ?? '').split('/')
  if (!repositoryId.test(repository) || !prNumber.test(pr) || extra !== undefined) {
    throw new RangeError('预览编号无效。')
  }
  const pages = new Map()
  let total = 0
  const until = now / 1000
  const available = await scanVisits(directory, until - 7 * day, until, (visit) => {
    if (visit.repository !== repository || visit.pr !== pr) return
    total++
    const { page } = visit
    if (pages.has(page) || pages.size < 5000) pages.set(page, (pages.get(page) ?? 0) + 1)
  })
  return {
    available, total, trackedPages: pages.size,
    pages: [...pages].map(([path, count]) => ({ path, count })).sort((a, b) => b.count - a.count || a.path.localeCompare(b.path)),
  }
}

export async function recentProjectVisits(directory, repositories, now = Date.now()) {
  if (!repositories.length) return new Map()
  const counts = new Map(repositories.map((id) => [id, 0]))
  const until = now / 1000
  const available = await scanVisits(directory, until - day, until, ({ repository }) => {
    if (counts.has(repository)) counts.set(repository, counts.get(repository) + 1)
  })
  return available ? counts : new Map()
}

function visitBuckets(since, until, duration) {
  const first = Math.floor(since / duration)
  const last = Math.floor(until / duration)
  const buckets = Array.from({ length: last - first + 1 }, (_, index) => ({
    start: (first + index) * duration * 1000, count: 0,
  }))
  return {
    buckets,
    add(timestamp) {
      if (timestamp >= since) buckets[Math.floor(timestamp / duration) - first].count++
    },
  }
}

export async function visitTrend(directory, repository, pr, now = Date.now()) {
  if ((repository != null && !repositoryId.test(repository)) ||
      (pr != null && (repository == null || !prNumber.test(pr)))) {
    throw new RangeError('仓库或 PR 编号无效。')
  }
  const until = now / 1000
  const dailyStart = Math.floor(until / day) * day - 6 * day
  const hourly = visitBuckets(until - day, until, hour)
  const daily = visitBuckets(dailyStart, until, day)
  const available = await scanVisits(directory, Math.min(dailyStart, until - day), until, (visit) => {
    if ((repository != null && visit.repository !== repository) || (pr != null && visit.pr !== pr)) return
    hourly.add(visit.timestamp)
    daily.add(visit.timestamp)
  })
  return { available, hourly: hourly.buckets, daily: daily.buckets }
}

import { lstatSync } from 'node:fs'
import { lstat, readFile, readdir, readlink } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { activeConfig, serviceCommand } from './deployment.mjs'
import { hostname, readEnv } from './config.mjs'
import { codeDirectory } from './releases.mjs'

const numericId = /^[1-9]\d{0,19}$/
const prNumber = /^[1-9]\d{0,9}$/
const releaseName = /^[a-f0-9]{40}-[1-9]\d{0,19}-[1-9]\d{0,8}-[a-f0-9]{64}$/
const repositoryName = /^[a-z\d-]{1,39}\/[a-z\d_.-]{1,100}$/i
const hostLabel = /^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$/
const isoDate = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null

async function previewAddress(domain, repositoryId, pr, path) {
  if (!domain) return null
  const { host } = await recordFor(path, '.repository-hostname.json')
  const root = hostname(domain).replace(/^preview\./, '')
  if (typeof host === 'string' && host.endsWith('.' + root)) {
    const labels = host.slice(0, -(root.length + 1)).split('.')
    if (labels.length === 2 && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(labels[0]) && hostLabel.test(labels[1])) {
      return `https://${host}/`
    }
  }
  const { label } = await recordFor(path, '.hostname.json')
  return `https://${hostLabel.test(label ?? '') ? label : `pr-${pr}-r${repositoryId}`}.${hostname(domain)}/`
}

async function deletedAddress(metadata, domain, repositoryId, pr, path) {
  const host = metadata.previewHost ?? (await recordFor(path, '.repository-hostname.json')).host
  if (host) {
    try {
      return `https://${hostname(host)}/`
    } catch {
      return null
    }
  }
  return previewAddress(domain, repositoryId, pr, path)
}

export function previewHealth(directory, request = fetch) {
  const cache = new Map()
  return async (ids) => {
    const targets = [...new Set(ids)]
    if (!targets.length || targets.length > 10 || targets.some((id) => {
      const [repositoryId, pr, extra] = id.split('/')
      return extra !== undefined || !numericId.test(repositoryId) || !prNumber.test(pr)
    })) throw new RangeError('预览编号无效或超出探测上限。')
    const active = activeConfig(directory)
    const domain = active && readEnv(active).PREVIEW_BASE_DOMAIN
    return Object.fromEntries(await Promise.all(targets.map(async (id) => {
      const [repositoryId, pr] = id.split('/')
      const path = join(directory, 'state', 'public', repositoryId, pr)
      const release = await inspect(join(path, 'current'), readlink)
      if (!domain || !releaseName.test(release ?? '') || !(await inspect(join(path, release), lstat))?.isDirectory()) {
        return [id, { state: 'inactive' }]
      }
      const key = `${domain}/${id}/${release}`
      let saved = cache.get(key)
      if (!saved || saved.until <= Date.now()) {
        const result = (async () => {
          try {
            const response = await request(await previewAddress(domain, repositoryId, pr, path), {
              method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(5000),
            })
            const html = /^text\/html(?:;|$)/i.test(response.headers.get('content-type') ?? '')
            return { state: response.ok && html ? 'reachable' : 'unreachable', http: response.status, checkedAt: new Date().toISOString() }
          } catch {
            return { state: 'unreachable', checkedAt: new Date().toISOString() }
          }
        })()
        if (cache.size >= 128) cache.delete(cache.keys().next().value)
        saved = { until: Date.now() + 45_000, result }
        cache.set(key, saved)
      }
      return [id, await saved.result]
    })))
  }
}

async function inspect(path, method, ...args) {
  try {
    return await method(path, ...args)
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR', 'EINVAL'].includes(error.code)) throw error
  }
}

async function folders(root, pattern) {
  const entries = await inspect(root, readdir, { withFileTypes: true }) ?? []
  return entries.filter((entry) => entry.isDirectory() && pattern.test(entry.name)).map((entry) => entry.name)
}

async function sizeOf(root) {
  let bytes = 0
  const todo = [root]
  while (todo.length) {
    for (const entry of await inspect(todo.pop(), readdir, { withFileTypes: true }) ?? []) {
      const path = join(entry.parentPath, entry.name)
      if (entry.isDirectory()) todo.push(path)
      if (entry.isFile()) bytes += (await inspect(path, lstat))?.size ?? 0
    }
  }
  return bytes
}

async function recordFor(root, filename = '.preview.json') {
  const path = join(root, filename)
  const info = await inspect(path, lstat)
  if (!info?.isFile() || info.size > 8192) return {}
  try {
    const value = JSON.parse(await readFile(path, 'utf8'))
    return value && typeof value === 'object' ? value : {}
  } catch {
    return {}
  }
}

function catalogRows(root, { repositoryId, view, limit = -1, offset = 0 }) {
  const path = join(root, '.preview-catalog', 'metadata.sqlite')
  try {
    if (!lstatSync(path).isFile()) throw new Error('Invalid preview catalog file')
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  const database = new DatabaseSync(path, { readOnly: true })
  try {
    database.exec('PRAGMA busy_timeout = 1500')
    const version = database.prepare('PRAGMA user_version').get().user_version
    if (version === 0) return null
    if (version !== 1) throw new Error('Unsupported preview catalog schema')
    const deleted = view === 'deleted'
    const scope = deleted ? 'deleted_at IS NOT NULL'
      : view === 'current' ? "entry = '' AND deleted_at IS NULL" : "entry = ''"
    const order = deleted ? 'deleted_at' : 'deployed_at'
    const where = repositoryId === undefined ? scope : scope + ' AND repository_id = ?'
    const parameters = repositoryId === undefined ? [] : [repositoryId]
    return database.prepare(`
      SELECT repository_id AS repositoryId, pr, entry, record FROM preview_records
      WHERE ${where} ORDER BY ${order} DESC, repository_id, pr, entry LIMIT ? OFFSET ?
    `).all(...parameters, limit, offset).map(({ record, ...row }) => ({ ...row, record: JSON.parse(record) }))
  } finally {
    database.close()
  }
}

export function queryPreviewRecords(directory, { repositoryId, view = 'current', page = '1', limit = '50' } = {}) {
  if ((repositoryId !== undefined && !numericId.test(repositoryId))
      || !['current', 'deleted', 'latest'].includes(view) || !/^[1-9]\d{0,5}$/.test(page)
      || !/^[1-9]\d{0,2}$/.test(limit) || Number(limit) > 100) {
    throw new RangeError('仓库、记录类型或分页参数无效。')
  }
  const size = Number(limit)
  const rows = catalogRows(join(directory, 'state', 'public'), {
    repositoryId, view, limit: size + 1, offset: (Number(page) - 1) * size,
  })
  return rows && { page: Number(page), hasNext: rows.length > size, records: rows.slice(0, size) }
}

async function* previewGroups(root, selected, view) {
  const rows = catalogRows(root, { repositoryId: selected, view: view === 'deleted' ? view : 'latest' })
  if (rows) {
    for (const { repositoryId, pr, record } of rows) yield { repositoryId, pr, records: [record] }
    return
  }
  const repositories = selected === undefined ? await folders(root, numericId) : [selected]
  for (const repositoryId of repositories) {
    const repoPath = join(root, repositoryId)
    if (selected !== undefined && !(await inspect(repoPath, lstat))?.isDirectory()) continue
    for (const pr of await folders(repoPath, prNumber)) {
      const path = join(repoPath, pr)
      const records = [await recordFor(path)]
      if (view === 'deleted') {
        const archive = join(path, '.deletions')
        const entries = await inspect(archive, readdir, { withFileTypes: true }) ?? []
        for (const entry of entries) {
          if (entry.isFile() && /^[a-f0-9]{64}\.json$/.test(entry.name)) records.push(await recordFor(archive, entry.name))
        }
      }
      yield { repositoryId, pr, records }
    }
  }
}

export async function listPreviews(directory, { repositoryId: selected, includeStorage = true, view = 'current' } = {}) {
  if (selected !== undefined && !numericId.test(selected)) throw new RangeError('仓库编号无效。')
  const active = activeConfig(directory)
  const domain = active ? readEnv(active).PREVIEW_BASE_DOMAIN : ''
  const root = join(directory, 'state', 'public')
  const rows = []
  const seen = new Set()
  for await (const { repositoryId, pr, records } of previewGroups(root, selected, view)) {
    const path = join(root, repositoryId, pr)
    const historical = view === 'deleted'
    const current = historical ? null : await inspect(join(path, 'current'), readlink)
    for (const item of records) {
      const release = current || item.release
      if (!releaseName.test(release ?? '')) continue
      const metadata = item.release === release ? item : {}
      const deleted = Boolean(metadata.deletedAt)
      if ((historical && !deleted) || (view === 'current' && deleted && !current)) continue
      const id = historical ? `${repositoryId}/${pr}/${release}/${metadata.deletedAt}` : `${repositoryId}/${pr}`
      if (seen.has(id)) continue
      seen.add(id)

      const storage = {}
      if (includeStorage && !historical) {
        const history = await folders(path, releaseName)
        storage.bytes = 0
        for (const name of history) storage.bytes += await sizeOf(join(path, name))
        storage.versions = history.length
      }
      const info = historical ? null : await inspect(join(path, release), lstat)
      const online = Boolean(current && info?.isDirectory())
      if (includeStorage && !current && !deleted && info?.isDirectory()) {
        const entry = await inspect(join(path, release, 'index.html'), lstat)
        storage.canReopen = Boolean(active && entry?.isFile() && entry.size > 0)
      }
      const repository = repositoryName.test(metadata.repository ?? '') ? metadata.repository : null
      rows.push({
        id, repositoryId, repository, pr, release, ...storage,
        actor: typeof metadata.actor === 'string' ? metadata.actor : null,
        author: typeof metadata.author === 'string' ? metadata.author : null,
        sha: release.split('-')[0], runId: numericId.test(metadata.runId ?? '') ? metadata.runId : release.split('-')[1],
        deployedAt: isoDate(metadata.deployedAt) ?? info?.mtime.toISOString() ?? null,
        expiresAt: isoDate(metadata.expiresAt), deletedAt: isoDate(metadata.deletedAt), unpublishedAt: isoDate(metadata.unpublishedAt),
        reopenedAt: isoDate(metadata.reopenedAt),
        status: online ? 'online' : deleted ? 'deleted' : 'offline',
        url: online ? await previewAddress(domain, repositoryId, pr, path) : null,
        ...((historical || (!online && !deleted && includeStorage)) && { previousUrl: await deletedAddress(metadata, domain, repositoryId, pr, path) }),
      })
    }
  }

  const order = view === 'deleted' ? 'deletedAt' : 'deployedAt'
  rows.sort((a, b) => (Date.parse(b[order]) || 0) - (Date.parse(a[order]) || 0))
  const recorded = new Map()
  for (const row of rows) if (row.repository && !recorded.has(row.repositoryId)) recorded.set(row.repositoryId, row.repository)
  for (const row of rows) {
    row.repository ??= recorded.get(row.repositoryId) ?? null
    if (row.repository) {
      row.githubUrl = `https://github.com/${row.repository}/pull/${row.pr}`
      if (row.runId) row.runUrl = `https://github.com/${row.repository}/actions/runs/${row.runId}`
    }
  }
  return rows
}

export async function listProjects(directory, { includeStorage = false, includeQuota = false } = {}) {
  const projects = new Map()
  for (const row of await listPreviews(directory, { includeStorage, view: 'latest' })) {
    const project = projects.get(row.repositoryId) ?? {
      repositoryId: row.repositoryId, repository: row.repository, previewCount: 0, publishedCount: 0, lastActivityAt: null,
      publicHealth: { reachable: 0, unreachable: 0, unverified: 0 },
    }
    if (row.status !== 'deleted') project.previewCount++
    if (includeStorage) project.bytes = (project.bytes ?? 0) + row.bytes
    if (row.status === 'online') {
      project.publishedCount++
      project.publicHealth.unverified++
    }
    for (const time of [row.deployedAt, row.unpublishedAt, row.deletedAt, row.reopenedAt]) {
      if (time && (!project.lastActivityAt || Date.parse(time) > Date.parse(project.lastActivityAt))) project.lastActivityAt = time
    }
    projects.set(row.repositoryId, project)
  }
  if (includeQuota && projects.size) {
    const limit = await repositoryQuota(directory)
    if (limit !== null) {
      for (const project of projects.values()) {
        const { repositoryId } = project
        try {
          const staged = await sizeOf(join(directory, 'state', 'public-incoming', repositoryId))
          const published = await sizeOf(join(directory, 'state', 'public', repositoryId))
          project.quota = { used: staged + published, limit }
        } catch {
          // Storage details are optional. Keep published previews visible if usage cannot be read.
        }
      }
    }
  }
  return [...projects.values()].sort((a, b) => (Date.parse(b.lastActivityAt) || 0) - (Date.parse(a.lastActivityAt) || 0))
}

async function repositoryQuota(directory) {
  try {
    const { repositoryQuotaBytes } = JSON.parse(await readFile(join(codeDirectory(directory), 'preview', 'limits.json'), 'utf8'))
    if (Number.isSafeInteger(repositoryQuotaBytes) && repositoryQuotaBytes > 0) return repositoryQuotaBytes
  } catch {
    // A missing or invalid quota file must not hide existing repositories.
  }
  return null
}

export function managePreview(directory, { operation, repositoryId, pr, release }) {
  if (!['unpublish', 'delete', 'reopen'].includes(operation) || !numericId.test(repositoryId ?? '') ||
      !prNumber.test(pr ?? '') || !releaseName.test(release ?? '')) throw new Error('预览操作参数无效。')
  const active = activeConfig(directory)
  if (!active) throw new Error('预览服务尚未启动。')
  const output = serviceCommand(directory, active, ['exec', '-T', 'publisher', 'python3', '-m', 'preview.publish',
    '/srv/preview/incoming', '/srv/preview/published', '/run/config/repositories.json',
    '--manage-json', '--manage', operation, repositoryId, pr, release])
  const result = JSON.parse(output)
  if (result.ok !== true) throw new Error(result.error || '预览操作失败，请稍后重试。')
  return {
    delete: '已删除该 PR 的全部预览产物。', unpublish: '预览已下线。', reopen: '已重新开启预览，原链接已恢复。',
  }[operation]
}

import assert from 'node:assert/strict'
import { copyFileSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'

import { monitorResources, parseCpuPressure } from '../bin/admin-metrics.mjs'
import { previewVisits, recentProjectVisits, visitTrend } from '../bin/admin-visits.mjs'
import { listPreviews, listProjects, previewHealth, queryPreviewRecords } from '../bin/admin-previews.mjs'

function temporaryDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), 'preview-observability-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

test('reports real disk capacity and a bounded CPU sample', (t) => {
  const directory = temporaryDirectory(t)
  const metrics = monitorResources(directory)
  metrics.sample()
  const { disk, cpu } = metrics.snapshot()
  assert.ok(disk.total > 0 && disk.used >= 0)
  assert.ok(disk.available >= 0 && disk.used + disk.available <= disk.total)
  assert.ok(cpu.cores > 0)
  assert.equal(cpu.load.length, 3)
  assert.ok(cpu.usage === null || cpu.usage >= 0 && cpu.usage <= 100)
})

test('aggregates HTML visits per path, filtering other targets, assets and old logs', async (t) => {
  const directory = temporaryDirectory(t)
  const root = join(directory, 'state', 'visits')
  mkdirSync(root, { recursive: true })
  const now = Date.now()
  const sample = {
    ts: now / 1000 - 20, status: 200, visit_host: 'pr-1-r101.preview.example.test',
    visit_page: '/', visit_type: 'text/html; charset=utf-8',
  }
  const records = [
    sample, { ...sample, visit_page: '/index.html' },
    { ...sample, visit_page: '/guide.html', status: 304, visit_type: '' },
    { ...sample, visit_page: '/asset.js', visit_type: 'application/javascript' },
    { ...sample, visit_page: '/missing', status: 404 },
    { ...sample, visit_host: 'pr-1-r102.preview.example.test' },
    { ...sample, visit_page: '/old', ts: now / 1000 - 8 * 86400 },
  ]
  writeFileSync(join(root, 'preview-visits.json'), records.slice(0, 2).map((record) => JSON.stringify(record)).join('\n'))
  writeFileSync(join(root, 'preview-visits-2026-01-01T00-00-00.000.json'), records.slice(2).map((record) => JSON.stringify(record)).join('\n'))
  const result = await previewVisits(directory, '101/1', now)
  assert.equal(result.total, 3)
  assert.deepEqual(result.pages, [{ path: '/', count: 2 }, { path: '/guide.html', count: 1 }])
  await assert.rejects(previewVisits(directory, '../101/1', now), RangeError)
})

test('parses the Linux CPU pressure windows without conflating full pressure', () => {
  const psi = 'some avg10=2.14 avg60=1.23 avg300=0.27 total=320000\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0'
  assert.deepEqual(parseCpuPressure(psi), [2.14, 1.23, 0.27])
  assert.equal(parseCpuPressure(''), null)
})

test('shows rolling 24-hour visits by repository and UTC buckets for the selected PR', async (t) => {
  const directory = temporaryDirectory(t)
  const now = Date.parse('2026-12-07T05:30:00Z')
  const repositories = ['101', '102', '103']
  assert.deepEqual(await recentProjectVisits(directory, repositories, now), new Map())
  assert.equal((await visitTrend(directory, '101', null, now)).available, false)
  const log = join(directory, 'state', 'visits')
  mkdirSync(log, { recursive: true })
  const lines = [
    [101, 1, '2026-12-07T05:03:00Z'],
    [101, 1, '2026-12-06T05:29:59Z'], // within the daily chart, outside the rolling 24 hours
    [101, 2, '2026-12-06T05:30:00Z'],
    [101, 2, '2026-12-06T23:59:00Z'],
    [102, 1, '2026-12-07T04:00:00Z'],
    [101, 1, '2026-12-01T00:00:00Z'],
    [101, 1, '2026-11-30T23:59:59Z'],
    [101, 1, '2026-12-07T06:00:00Z'],
  ].map(([id, pr, at]) => JSON.stringify({
    visit_host: `pr-${pr}-r${id}.preview.example.test`, visit_page: '/', visit_type: 'text/html',
    status: 200, ts: Date.parse(at) / 1000,
  }))
  writeFileSync(join(log, 'preview-visits.json'), lines.join('\n'))
  assert.deepEqual(await recentProjectVisits(directory, repositories, now), new Map([['101', 3], ['102', 1], ['103', 0]]))
  const project = await visitTrend(directory, '101', null, now)
  assert.equal(project.hourly.reduce((total, bucket) => total + bucket.count, 0), 3)
  const selected = await visitTrend(directory, '101', '1', now)
  assert.equal(selected.hourly.at(-1).count, 1)
  assert.equal(selected.hourly.reduce((total, bucket) => total + bucket.count, 0), 1)
  assert.deepEqual(selected.daily.map(({ count }) => count), [1, 0, 0, 0, 0, 1, 1])
  const site = await visitTrend(directory, null, null, now)
  assert.equal(site.hourly.reduce((total, bucket) => total + bucket.count, 0), 4)
  assert.deepEqual(site.daily.map(({ count }) => count), [1, 0, 0, 0, 0, 3, 2])
  await assert.rejects(visitTrend(directory, '101', '../1', now), RangeError)
  await assert.rejects(visitTrend(directory, null, '1', now), RangeError)
})

test('probes only published preview homepages without following redirects or counting visits', async (t) => {
  const directory = temporaryDirectory(t)
  const local = join(directory, '.local')
  const config = join(local, 'configurations', 'config-test')
  mkdirSync(config, { recursive: true })
  writeFileSync(join(local, 'active-config'), 'config-test')
  writeFileSync(join(config, '.env'), 'PREVIEW_BASE_DOMAIN=preview.example.test\n', { mode: 0o600 })
  const release = `${'a'.repeat(40)}-1-1-${'b'.repeat(64)}`
  for (const pr of ['1', '2', '3']) {
    const root = join(directory, 'state', 'public', '101', pr)
    mkdirSync(join(root, release), { recursive: true })
    symlinkSync(release, join(root, 'current'))
  }
  const alias = 'dark-mode--sample-docs'
  const published = join(directory, 'state', 'public')
  writeFileSync(join(published, '101', '1', '.hostname.json'), JSON.stringify({ label: alias }))
  mkdirSync(join(published, '.hosts'))
  symlinkSync('../101/1', join(published, '.hosts', alias))
  const visits = join(directory, 'state', 'visits')
  mkdirSync(visits)
  writeFileSync(join(visits, 'preview-visits.json'), JSON.stringify({
    visit_host: `${alias}.preview.example.test`, visit_page: '/', visit_type: 'text/html',
    ts: Date.now() / 1000 - 1, status: 200,
  }) + '\n')
  assert.equal((await previewVisits(directory, '101/1')).total, 1)
  let calls = 0
  const probe = previewHealth(directory, async (url, options) => {
    calls++
    assert.equal(options.method, 'HEAD')
    assert.equal(options.redirect, 'manual')
    assert.match(url, /^https:\/\/(dark-mode--sample-docs|pr-[23]-r101)\.preview\.example\.test\/$/)
    if (url.includes('pr-2-')) return new Response(null, { status: 302 })
    if (url.includes('pr-3-')) throw new Error('network error')
    return new Response(null, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })
  })
  const results = await probe(['101/1', '101/2', '101/3', '101/4'])
  assert.equal(results['101/1'].state, 'reachable')
  assert.equal(results['101/2'].http, 302)
  assert.equal(results['101/2'].state, 'unreachable')
  assert.equal(results['101/3'].state, 'unreachable')
  assert.equal(results['101/4'].state, 'inactive')
  assert.deepEqual(await probe(['101/1', '101/1']), { '101/1': results['101/1'] })
  assert.equal(calls, 3)
  await assert.rejects(probe(['101/1/../2']), RangeError)
})

test('reports an empty project list before the service creates its directories', async (t) => {
  assert.deepEqual(await listProjects(temporaryDirectory(t), { includeQuota: true }), [])
})

test('groups previews by repository and expands only the selected repository', async (t) => {
  const directory = temporaryDirectory(t)
  const release = `${'a'.repeat(40)}-1-1-${'b'.repeat(64)}`
  const publishedAt = '2026-01-01T10:00:00Z'
  const deletedAt = '2026-01-02T10:00:00Z'
  for (const [id, pr, repository, deleted] of [
    ['101', '1', 'sample/docs', false], ['101', '2', 'sample/docs', true], ['102', '1', 'lab/site', false],
    ['103', '3', 'lab/history', true],
  ]) {
    const path = join(directory, 'state', 'public', id, pr)
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, '.preview.json'), JSON.stringify({ release, repository, deployedAt: publishedAt, deletedAt: deleted ? deletedAt : null }))
    if (!deleted) {
      mkdirSync(join(path, release))
      writeFileSync(join(path, release, 'index.html'), 'home')
      symlinkSync(release, join(path, 'current'))
    }
  }
  const projects = await listProjects(directory)
  assert.deepEqual(projects[0], {
    repositoryId: '101', repository: 'sample/docs', previewCount: 1, publishedCount: 1, lastActivityAt: deletedAt,
    publicHealth: { reachable: 0, unreachable: 0, unverified: 1 },
  })
  assert.equal(projects.find((project) => project.repositoryId === '103').previewCount, 0)
  assert.equal((await listProjects(directory, { includeStorage: true }))[0].bytes, 4)
  assert.deepEqual(await listProjects(directory, { includeQuota: true }), projects)
  const sha = 'a'.repeat(40)
  const tag = 'preview-' + sha
  const installed = join(directory, '.local', 'releases', tag, 'preview')
  mkdirSync(installed, { recursive: true })
  writeFileSync(join(directory, '.local', 'installed-version.json'), JSON.stringify({ current: { tag, sha } }))
  copyFileSync(new URL('../../preview/limits.json', import.meta.url), join(installed, 'limits.json'))
  const incoming = join(directory, 'state', 'public-incoming', '101')
  mkdirSync(incoming, { recursive: true })
  writeFileSync(join(incoming, 'staged.zip'), 'archive')
  const [withQuota] = await listProjects(directory, { includeQuota: true })
  assert.equal(withQuota.quota.limit, 5 * 1024 ** 3)
  assert.ok(withQuota.quota.used >= 11)
  const rows = await listPreviews(directory, { repositoryId: '101' })
  assert.deepEqual(rows.map((row) => row.id), ['101/1'])
  assert.equal(rows.find((row) => row.pr === '1').githubUrl, 'https://github.com/sample/docs/pull/1')
  const archived = join(directory, 'state', 'public', '101', '1', '.deletions')
  mkdirSync(archived)
  writeFileSync(join(archived, 'c'.repeat(64) + '.json'), JSON.stringify({
    release, repository: 'sample/docs', deployedAt: publishedAt, deletedAt: '2026-01-02T11:00:00Z',
    previewHost: 'pr-1.sample-docs.old-domain.test', actor: 'publisher',
  }))
  const tombstone = join(directory, 'state', 'public', '101', '2')
  writeFileSync(join(tombstone, '.repository-hostname.json'), JSON.stringify({ host: 'pr-2.sample-docs.old-domain.test' }))
  const history = await listPreviews(directory, { repositoryId: '101', view: 'deleted' })
  assert.deepEqual(history.map(({ pr, previousUrl }) => [pr, previousUrl]), [
    ['1', 'https://pr-1.sample-docs.old-domain.test/'],
    ['2', 'https://pr-2.sample-docs.old-domain.test/'],
  ])
  assert.equal(history[0].githubUrl, 'https://github.com/sample/docs/pull/1')
  assert.equal(history[0].runUrl, 'https://github.com/sample/docs/actions/runs/1')
  assert.equal(history[0].actor, 'publisher')
  assert.equal(history[1].deletedAt, deletedAt)
  assert.ok(history.every(({ url, status }) => status === 'deleted' && url === null))
  assert.deepEqual(await listPreviews(directory, { repositoryId: '103' }), [])
  assert.equal((await listPreviews(directory, { repositoryId: '103', view: 'deleted' }))[0].previousUrl, null)
  await assert.rejects(listPreviews(directory, { repositoryId: '../101' }), RangeError)
})

test('lists legacy deployment records without requesting GitHub', async (t) => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('Listing deployments must not call GitHub'))
  const directory = temporaryDirectory(t)
  const release = `${'a'.repeat(40)}-1-1-${'b'.repeat(64)}`
  const pr = join(directory, 'state', 'public', '301', '1')
  mkdirSync(join(pr, release), { recursive: true })
  writeFileSync(join(pr, release, 'index.html'), 'preview')
  symlinkSync(release, join(pr, 'current'))
  const [row] = await listPreviews(directory, { repositoryId: '301' })
  assert.equal(row.status, 'online')
  assert.equal(row.repository, null)
  assert.equal(row.githubUrl, undefined)
})

test('pages through SQLite without reading preview directories', (t) => {
  const directory = temporaryDirectory(t)
  const root = join(directory, 'state', 'public', '.preview-catalog')
  mkdirSync(root, { recursive: true })
  const database = new DatabaseSync(join(root, 'metadata.sqlite'))
  try {
    database.exec(`
      PRAGMA user_version = 1;
      CREATE TABLE preview_records (repository_id TEXT, pr TEXT, entry TEXT, deployed_at REAL,
        deleted_at REAL, expires_at REAL, record TEXT);
    `)
    const insert = database.prepare('INSERT INTO preview_records VALUES (?, ?, ?, ?, ?, ?, ?)')
    database.exec('BEGIN')
    for (let pr = 1; pr <= 3000; pr++) {
      insert.run(pr <= 2500 ? '101' : '102', String(pr), '', pr, null, null, JSON.stringify({ actor: 'fixture' }))
    }
    insert.run('101', '1', 'archive', 0, 1, null, '{"deletedAt":"2026-01-01T00:00:00Z"}')
    insert.run('101', '1', 'pending', 4000, null, null, '{}')
    database.exec('COMMIT')
  } finally {
    database.close()
  }
  const first = queryPreviewRecords(directory, { repositoryId: '101', limit: '100' })
  assert.equal(first.records.length, 100)
  assert.equal(first.records[0].pr, '2500')
  assert.equal(first.records[99].pr, '2401')
  assert.equal(first.hasNext, true)
  const last = queryPreviewRecords(directory, { repositoryId: '101', page: '25', limit: '100' })
  assert.equal(last.records[99].pr, '1')
  assert.equal(last.hasNext, false)
  assert.equal(queryPreviewRecords(directory, { view: 'deleted' }).records[0].entry, 'archive')
  assert.throws(() => queryPreviewRecords(directory, { limit: '101' }), RangeError)
})

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { automaticUpdates, saveUpdatePolicy, updatePolicy } from '../bin/auto-updates.mjs'

const repository = 'example/prbeacon'
const preview = { enabled: true, channel: 'preview', minutes: 10 }
const sha = '1'.repeat(40)
const current = { tag: 'v1.0.0', sha: '0'.repeat(40) }
const candidate = { tag: 'preview-' + sha, sha, comparison: 'ahead', aheadBy: 1, behindBy: 0, signature: { size: 64 } }

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'pb-auto-'))
  const state = { root, sent: [], queries: [], available: true, candidate }
  state.checker = { repository, latest: async channel => {
    state.queries.push(channel)
    return state.candidate
  } }
  state.make = () => automaticUpdates(root, { source: () => state.checker, current,
    available: () => state.available, submit: c => state.sent.push(c) })
  state.auto = state.make()
  t.after(() => { state.auto.stop(); rmSync(root, { recursive: true, force: true }) })
  return state
}

test('default off, explicit preview interval, no overlapping or repeated install after restart', async t => {
  const f = fixture(t)
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() })
  f.auto.start()
  t.mock.timers.tick(3600_000)
  assert.equal(f.auto.status().nextAt, null)
  assert.deepEqual(f.queries, [])
  saveUpdatePolicy(f.root, repository, preview)
  assert.equal(updatePolicy(f.root, 'other/app').enabled, false)
  f.auto.start()
  t.mock.timers.tick(599_999)
  assert.deepEqual(f.queries, [])
  t.mock.timers.tick(1)
  await f.auto.check()
  assert.deepEqual(f.queries, ['preview'])
  assert.deepEqual(f.sent, [{ ...candidate, repository, automatic: true }])
  f.auto.stop()
  await f.make().check()
  assert.equal(f.sent.length, 1)
  assert.equal(f.queries.length, 2)
})

test('disable or change source while a check is pending cancels installation', async t => {
  const f = fixture(t)
  saveUpdatePolicy(f.root, repository, preview)
  const first = f.auto.check()
  saveUpdatePolicy(f.root, repository, { ...preview, enabled: false })
  f.auto.start()
  await first
  saveUpdatePolicy(f.root, repository, preview)
  const second = f.auto.check()
  f.checker = { ...f.checker, repository: 'other/app' }
  await second
  assert.equal(f.sent.length, 0)
})

test('only forward signed candidates from the selected channel can reach the installer', async t => {
  const f = fixture(t)
  const policy = { ...preview, channel: 'stable' }
  for (const invalid of [{ channel: 'test' }, { minutes: 0 }, { minutes: 5 }, { enabled: 'true' }]) {
    assert.throws(() => saveUpdatePolicy(f.root, repository, { ...policy, ...invalid }))
  }
  saveUpdatePolicy(f.root, repository, policy)
  const stable = { ...candidate, tag: 'v1.1.0' }
  for (const change of [{ tag: candidate.tag }, { signature: null }, { comparison: 'unknown' },
    { comparison: 'diverged' }, { behindBy: 1 }, { aheadBy: null }, { sha: current.sha }]) {
    f.candidate = { ...stable, ...change }
    await f.auto.check()
  }
  f.candidate = stable
  f.available = false
  await f.auto.check()
  assert.equal(f.sent.length, 0)
  f.available = true
  await f.auto.check()
  assert.equal(f.sent.length, 1)
  assert.ok(f.queries.every(channel => channel === 'stable'))
})

test('an upload postpones auto installation until the next idle tick', async t => {
  const f = fixture(t)
  saveUpdatePolicy(f.root, repository, preview)
  const folder = join(f.root, 'state/public-incoming/42/.authorizations/run')
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, 'put'), 'fixture')
  await f.auto.check()
  assert.equal(f.sent.length, 0)
  writeFileSync(join(folder, 'done'), '')
  await f.auto.check()
  assert.equal(f.sent.length, 1)
})

test('waiting deployment and late upload defer installation without losing the next retry', async t => {
  const f = fixture(t)
  saveUpdatePolicy(f.root, repository, preview)
  const catalog = join(f.root, 'state/public/.preview-catalog')
  mkdirSync(catalog, { recursive: true })
  const db = new DatabaseSync(join(catalog, 'metadata.sqlite'))
  try {
    db.exec("CREATE TABLE deployment_jobs(target,host,job,phase,message,created); INSERT INTO deployment_jobs(phase) VALUES ('waiting')")
    await f.auto.check()
    assert.equal(f.sent.length, 0)
    db.exec("UPDATE deployment_jobs SET phase='ready'")
    await f.auto.check()
    assert.equal(f.sent.length, 1)
    writeFileSync(join(f.root, '.local/update-result.json'), JSON.stringify({ phase: 'deferred', deferredTag: candidate.tag }))
    await f.make().check()
    assert.equal(f.sent.length, 2)
  } finally { db.close() }
})

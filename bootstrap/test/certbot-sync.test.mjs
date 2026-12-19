import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { certificateEnvironment, runDeployment } from '../bin/deployment.mjs'

test('certificate synchronization waits for an ongoing deployment instead of losing the renewal hook',
  { skip: process.platform !== 'linux', timeout: 10000 }, async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'prbeacon-sync-lock-'))
    mkdirSync(join(root, '.local'))
    const holder = spawn('flock', [join(root, '.local/deployment.lock'),
      'sh', '-c', 'printf locked; sleep 1'], { stdio: ['ignore', 'pipe', 'pipe'] })
    t.after(() => { holder.kill(); rmSync(root, { recursive: true, force: true }) })
    await once(holder.stdout, 'data')
    // Reaching configuration validation proves the lock was acquired after the
    // other process released it; immediate contention must not discard this run.
    assert.throws(() => runDeployment(root, 'sync-certificate', '{}'), /请先启用部署配置/)
  })

test('certificate renewal keeps Workers routing without sourcing unrelated settings', t => {
  const root = mkdtempSync(join(tmpdir(), 'prbeacon-sync-env-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, '.local'))
  assert.deepEqual(certificateEnvironment(root, {}), {})
  const settings = { PRBEACON_WORKER_ACCOUNT_ID: 'a'.repeat(32), PRBEACON_WORKER_SERVICE: 'preview',
    PRBEACON_WORKER_SECRET: 'b'.repeat(64), PRBEACON_PREVIEW_TUNNEL_ID: 'tunnel' }
  writeFileSync(join(root, '.local/admin.env'), Object.entries({ ...settings, PATH: 'invalid' })
    .map(([key, value]) => key + '=' + value).join('\n'))
  assert.deepEqual(certificateEnvironment(root, { PRBEACON_WORKER_SERVICE: 'override' }),
    { ...settings, PRBEACON_WORKER_SERVICE: 'override' })
})

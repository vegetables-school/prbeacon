import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { runDeployment } from '../bin/deployment.mjs'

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

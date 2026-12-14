import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { verifyOriginCertificate } from '../bin/tls-health.mjs'

test('TLS health verifies the leaf actually served, rejecting a stale certificate', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'prbeacon-tls-health-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'tls'))
  for (const name of ['live', 'renewed']) {
    execFileSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '2',
      '-subj', '/CN=upload.example.test', '-addext', 'subjectAltName=DNS:upload.example.test',
      '-out', join(dir, name + '.pem'), '-keyout', join(dir, name + '.key')], { stdio: 'ignore' })
  }
  const child = spawn(process.execPath, ['-e', `
    const fs = require('node:fs'), tls = require('node:tls')
    const dir = process.argv[1]
    tls.createServer({cert: fs.readFileSync(dir + '/live.pem'), key: fs.readFileSync(dir + '/live.key')}, s => s.end())
      .listen(0, '127.0.0.1', function () { console.log(this.address().port) })
  `, dir], { stdio: ['ignore', 'pipe', 'pipe'] })
  t.after(() => child.kill())
  const port = String((await Promise.race([once(child.stdout, 'data'), once(child, 'exit').then(([code]) => { throw new Error('TLS fixture exited: ' + code) })]))[0]).trim()
  writeFileSync(join(dir, '.env'), `PREVIEW_UPLOAD_DOMAIN=upload.example.test\nPREVIEW_HTTPS_PUBLISH=127.0.0.1:${port}:8443\n`, { mode: 0o600 })
  writeFileSync(join(dir, 'tls/fullchain.pem'), readFileSync(join(dir, 'live.pem')))
  verifyOriginCertificate(dir)
  writeFileSync(join(dir, 'tls/fullchain.pem'), readFileSync(join(dir, 'renewed.pem')))
  assert.throws(() => verifyOriginCertificate(dir), /未加载同步后的证书/)
})

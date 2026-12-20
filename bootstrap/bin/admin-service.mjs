#!/usr/bin/env node

import { fork } from 'node:child_process'
import { once } from 'node:events'
import { get } from 'node:http'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'

import { updatePolicy, uploadsActive } from './auto-updates.mjs'
import { assertRootlessDocker } from './runtime.mjs'
import { channelOf, activeVersion, codeDirectory, configuredReleaseSource, githubReleases, releaseSource, runningVersion } from './releases.mjs'
import { activateRelease, recoverInterruptedUpdate, stageRelease, withDeploymentLock, writeUpdateResult } from './update-install.mjs'

const args = process.argv.slice(2)
const { values } = parseArgs({
  args,
  options: { dir: { type: 'string', default: '/opt/prbeacon' }, port: { type: 'string', default: '8941' },
    bundle: { type: 'boolean' }, rootless: { type: 'boolean' } },
})
if (values.rootless || (process.platform === 'linux' && values.bundle)) process.env.PRBEACON_ROOTLESS = '1'
assertRootlessDocker()
const root = resolve(values.dir)
const port = Number(values.port)
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('后台端口必须是 1024–65535。')
let child
let switching = false
let shutdown = false
let job

async function stopAdmin() {
  const process = child
  child = null
  if (!process || process.exitCode !== null || process.signalCode !== null) return
  const exited = once(process, 'exit')
  const force = setTimeout(() => process.kill('SIGKILL'), 5000)
  process.kill('SIGTERM')
  try {
    await exited
  } finally {
    clearTimeout(force)
  }
}

function healthy(pid, sha) {
  return new Promise((resolve) => {
    const request = get(`http://127.0.0.1:${port}/healthz`, { agent: false, signal: AbortSignal.timeout(500) }, (response) => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', (chunk) => { body += chunk })
      response.on('error', () => resolve(false))
      response.on('end', () => {
        try {
          const result = JSON.parse(body)
          resolve(response.statusCode === 200 && result.pid === pid && result.sha === sha)
        } catch {
          resolve(false)
        }
      })
    })
    request.on('error', () => resolve(false))
  })
}

async function startAdmin(code, version) {
  if (shutdown) throw new Error('管理服务正在停止。')
  const args = ['admin', '--dir', root, '--port', String(port), ...(values.bundle ? ['--bundle'] : [])]
  const started = fork(join(code, 'bootstrap/bin/prbeacon.mjs'), args, {
    env: { ...process.env, PRBEACON_AUTO_UPDATE_PROTOCOL: '1', PRBEACON_SUPERVISED: '1', PRBEACON_DYNAMIC_UPDATE_SOURCE: '1', PRBEACON_SIGNED_UPDATES: '1' },
    stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
  })
  child = started
  let ready = false
  let queued
  started.on('error', (error) => console.error(error.message))
  started.once('exit', () => {
    if (child === started && !switching && !shutdown) {
      process.exitCode = 1
      child = null
    }
  })
  function submit(install) {
    if (!install || child !== started || switching || shutdown) return
    if (!ready) {
      queued = install
      return
    }
    switching = true
    job = performUpdate(install).finally(() => { switching = false })
  }
  started.on('message', ({ install } = {}) => submit(install))
  const sha = version?.sha ?? runningVersion(code)?.sha ?? null
  for (let attempt = 0; attempt < 40; attempt++) {
    if (started.exitCode !== null || started.signalCode !== null) break
    if (await healthy(started.pid, sha)) {
      ready = true
      if (queued) submit(queued)
      return
    }
    await delay(250)
  }
  if (child === started) await stopAdmin()
  throw new Error('新版管理后台未通过本机健康检查。')
}

async function performUpdate(candidate) {
  try {
    await withDeploymentLock(root, async () => {
      recoverInterruptedUpdate(root)
      writeUpdateResult(root, { phase: 'running', message: '正在下载并安装版本。' })
      const configured = configuredReleaseSource(root)
      const selected = candidate.repository ?? releaseSource()?.repository
      if (!configured || configured.repository !== selected) {
        throw new Error('更新源已变更，请重新检测版本。')
      }
      if (candidate.automatic) {
        const policy = updatePolicy(root, selected)
        if (!policy.enabled || policy.channel !== channelOf(candidate.tag) ||
            candidate.comparison !== 'ahead' || candidate.behindBy !== 0 || !(candidate.aheadBy > 0)) {
          throw new Error('自动更新策略或版本已变更。')
        }
      }
      const staged = await stageRelease(root, githubReleases(configured), candidate)
      if (candidate.automatic && uploadsActive(root)) {
        writeUpdateResult(root, { phase: 'deferred', deferredTag: candidate.tag, message: '上传正在进行，已推迟切换。' })
        return
      }
      if (shutdown) throw new Error('管理服务正在停止。')
      await activateRelease(root, candidate, startAdmin, { stopAdmin, ...staged })
    })
  } catch (error) {
    writeUpdateResult(root, { phase: 'error', message: error.message })
  } finally {
    if (!child && !shutdown) process.exitCode = 1
  }
}

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, async () => {
    shutdown = true
    // Release the deployment lock only after an ongoing transaction has rolled back.
    await job
    await stopAdmin()
  })
}

try {
  try {
    await withDeploymentLock(root, () => recoverInterruptedUpdate(root))
  } catch (error) {
    writeUpdateResult(root, { phase: 'error', message: error.message })
  }
  const version = activeVersion(root)?.current ?? null
  await startAdmin(codeDirectory(root, version), version)
} catch (error) {
  console.error(error.message)
  await stopAdmin()
  process.exitCode = 1
}

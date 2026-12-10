import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  certificateNames, hasConfig, importConfig, installCertificate, prepareCertificate, readEnv, replaceFile, stat,
} from './config.mjs'
import { copyRenewalConfig, hasVerifiedDraftDns, prepareDraftCertificate, renewCertificate, verifyDraftDns } from './renewal.mjs'
import { prepareState, run } from './runtime.mjs'
import { activeVersion, codeDirectory, imageName } from './releases.mjs'

const modulePath = fileURLToPath(import.meta.url)
const local = (root) => join(root, '.local')
const revisions = (root) => join(local(root), 'configurations')
const marker = (root) => join(local(root), 'active-config')
const pending = (root) => join(local(root), 'pending-config')
const files = ['.env', 'owners.json', 'tls/fullchain.pem', 'tls/privkey.pem']
const revisionName = /^config-[A-Za-z0-9]+$/

export function activeConfig(root) {
  if (!stat(marker(root))) return undefined
  const name = readFileSync(marker(root), 'utf8').trim()
  if (!revisionName.test(name) || !stat(join(revisions(root), name))?.isDirectory()) {
    throw new Error('已启用的配置快照不可用')
  }
  return join(revisions(root), name)
}

export function serviceCommand(root, config, args, version = activeVersion(root)?.current) {
  const keyOwner = stat(join(config, 'tls', 'privkey.pem'))
  const code = codeDirectory(root, version)
  const env = {
    PREVIEW_CONFIG_DIR: config,
    PREVIEW_REPOSITORY_ROOT_PATTERN: readEnv(config).PREVIEW_BASE_DOMAIN?.replace(/^preview\./, '').replaceAll('.', '[.]') || 'invalid[.]invalid',
    PREVIEW_REPOSITORY_ROOT: readEnv(config).PREVIEW_BASE_DOMAIN?.replace(/^preview\./, '') || 'invalid.invalid',
    PREVIEW_CODE_DIR: code,
    PREVIEW_PUBLISHER_IMAGE: version ? imageName(version.tag) : '',
    PREVIEW_CADDY_UID: String(keyOwner?.uid ?? process.getuid()),
    PREVIEW_CADDY_GID: String(keyOwner?.gid ?? process.getgid()),
  }
  const definition = code === root ? ['-f', 'compose.yaml']
    : ['--project-directory', root, '-f', join(code, 'compose.yaml'), '-f', join(code, 'compose.release.yaml')]
  return run('docker', ['compose', '--env-file', join(config, '.env'), ...definition, ...args], root, true, env)
}

function checkedConfig(root, config, version) {
  if (!files.every((file) => hasConfig(config, file))) throw new Error('请先保存配置和证书')
  const compose = JSON.parse(serviceCommand(root, config, ['config', '--format', 'json'], version))
  prepareCertificate(config, certificateNames(config, readEnv(config)), undefined, run)
  prepareState(root, compose.services?.publisher?.user, compose.services?.caddy?.user)
}

function start(root, config, build, version = activeVersion(root)?.current) {
  serviceCommand(root, config, ['up', '-d', build && !version ? '--build' : '--no-build',
    '--force-recreate', '--wait', '--wait-timeout', '90'], version)
}

export function restartVersion(root, version) {
  const config = activeConfig(root) || root
  if (stat(pending(root))) throw new Error('有待恢复的配置，请先从发布配置页面恢复服务。')
  checkedConfig(root, config, version)
  start(root, config, false, version)
}

export function hasRunningVersionStack(root) {
  if (activeConfig(root)) return true
  if (!files.every((file) => hasConfig(root, file))) return false
  return Boolean(serviceCommand(root, root, ['ps', '--status', 'running', '--services']).trim())
}

function recover(root, previous) {
  const { candidate, legacy } = JSON.parse(readFileSync(pending(root), 'utf8'))
  if (!revisionName.test(candidate)) throw new Error('待恢复的配置快照不可用')
  if (previous || legacy) start(root, previous || root, false)
  else serviceCommand(root, join(revisions(root), candidate), ['down'])
  rmSync(pending(root))
}

function activate(root, candidate, previous, build) {
  // Older installs have no validated snapshot. Try to bring them back using the root config.
  const legacy = !previous && files.every((file) => hasConfig(root, file)) &&
    Boolean(serviceCommand(root, root, ['ps', '--status', 'running', '--services']).trim())
  replaceFile(pending(root), JSON.stringify({ candidate: basename(candidate), legacy }), 0o600)
  try {
    start(root, candidate, build)
    replaceFile(marker(root), basename(candidate), 0o600)
  } catch (error) {
    try {
      recover(root, previous)
    } catch {
      throw new Error(`应用配置失败，恢复也未通过健康检查。请查看容器日志。(${error.message})`)
    }
    const message = previous ? '应用配置失败，已恢复上一份健康配置。'
      : legacy ? '应用配置失败，已使用原部署目录重新启动。'
      : '首次启动未通过健康检查，已停止本次启动的容器。'
    throw new Error(`${message}(${error.message})`)
  }
  rmSync(pending(root))
}

function retainRenewedCertificate(candidate, previous) {
  const stamp = join(previous, 'previous-certificate')
  if (!stat(stamp) || !hasConfig(candidate, 'tls/fullchain.pem')) return false
  const saved = readFileSync(stamp, 'utf8')
  const draft = readFileSync(join(candidate, 'tls/fullchain.pem'))
  if (createHash('sha256').update(draft).digest('hex') !== saved) return false
  try {
    installCertificate(candidate, readEnv(candidate), readFileSync(join(previous, 'tls/fullchain.pem')),
      readFileSync(join(previous, 'tls/privkey.pem')))
  } catch {
    // A different domain or project list needs its own certificate.
    return false
  }
  writeFileSync(join(candidate, 'previous-certificate'), saved, { mode: 0o600 })
  return true
}

function saveRenewedCertificateStamp(candidate, previous) {
  const earlier = join(previous, 'previous-certificate')
  const oldChain = readFileSync(join(previous, 'tls/fullchain.pem'))
  const hash = stat(earlier) ? readFileSync(earlier, 'utf8') : createHash('sha256').update(oldChain).digest('hex')
  writeFileSync(join(candidate, 'previous-certificate'), hash, { mode: 0o600 })
}

export function checkDeploymentDirectory(root) {
  const previous = activeConfig(root)
  if ((previous && !hasConfig(previous, 'owners.json')) ||
      (!previous && stat(join(root, 'projects.json')))) {
    throw new Error('检测到旧版预览配置，请为公开预览使用独立部署目录。')
  }
  return previous
}

async function configure(root, mode) {
  const previous = checkDeploymentDirectory(root)
  if (mode === 'apply' && !hasConfig(root, 'owners.json')) {
    throw new Error('启动上传服务前请先填写允许发布的 GitHub 用户或组织。')
  }
  if (stat(pending(root))) recover(root, previous)
  if (mode === 'restart') {
    checkedConfig(root, previous || root)
    start(root, previous || root, false)
    return '已使用生效中的配置重启，健康检查通过。'
  }
  const renewing = mode === 'renew' || mode === 'renew-now'
  if (mode === 'prepare-certificate') return prepareDraftCertificate(root)
  if (renewing && !previous) return (await prepareDraftCertificate(root, true)) || '暂无生效配置。'
  let draftStatus = ''
  if (mode === 'renew') {
    try {
      draftStatus = await prepareDraftCertificate(root, true)
    } catch (error) {
      draftStatus = '草稿证书检查失败：' + error.message
    }
  }
  mkdirSync(revisions(root), { recursive: true, mode: 0o700 })
  const candidate = mkdtempSync(join(revisions(root), 'config-'))
  let applying = false
  try {
    importConfig(candidate, renewing ? previous : root)
    const useActiveCredentials = renewing || (previous && !hasVerifiedDraftDns(root, readEnv(candidate)))
    copyRenewalConfig(root, candidate, useActiveCredentials ? previous : undefined)
    if (renewing) {
      if (!await renewCertificate(root, candidate, readEnv(candidate), mode === 'renew-now')) return ('证书无需续期。' + draftStatus)
      saveRenewedCertificateStamp(candidate, previous)
    } else if (previous) {
      retainRenewedCertificate(candidate, previous)
    }
    if (!renewing) await verifyDraftDns(candidate, process.env.PR_PREVIEW_PUBLIC_IPV4)
    checkedConfig(root, candidate)
    applying = true
    activate(root, candidate, previous, !renewing)
    for (const name of readdirSync(revisions(root)).filter((entry) => revisionName.test(entry))) {
      const path = join(revisions(root), name)
      if (path !== previous && path !== candidate) rmSync(path, { recursive: true, force: true })
    }
    return renewing ? '证书已更新，健康检查通过。' + draftStatus : '配置已应用，健康检查通过。'
  } finally {
    if (!applying || (!stat(pending(root)) && activeConfig(root) !== candidate)) {
      rmSync(candidate, { recursive: true, force: true })
    }
  }
}

export function runDeployment(root, mode) {
  mkdirSync(local(root), { recursive: true, mode: 0o700 })
  const result = spawnSync('flock', ['-n', '-E', '75', join(local(root), 'deployment.lock'), process.execPath,
    modulePath, mode, root], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
  if (result.error) throw result.error
  if (result.status === 75) throw new Error('已有部署或续期在运行，请稍后再试。')
  const message = result.stdout?.trim() || '部署任务意外结束。'
  if (result.status !== 0) throw new Error(message)
  return message
}

if (process.argv[1] && resolve(process.argv[1]) === modulePath) {
  const [, , mode, root] = process.argv
  try {
    if (!['apply', 'restart', 'renew', 'renew-now', 'prepare-certificate'].includes(mode) || !root) throw new Error('Invalid deployment operation')
    console.log(await configure(root, mode))
  } catch (error) {
    console.log(error.message)
    process.exitCode = 1
  }
}

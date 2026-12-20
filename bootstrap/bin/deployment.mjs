import { spawnSync } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { parseEnv } from 'node:util'
import { fileURLToPath } from 'node:url'

import {
  certificateNames, hasConfig, importConfig, installCertificate, prepareCertificate, readEnv, replaceFile, stat,
} from './config.mjs'
import { copyRenewalConfig, hasVerifiedDraftDns, prepareDraftCertificate, renewCertificate, verifyDraftDns } from './renewal.mjs'
import { assertRootlessDocker, prepareState, rootlessEnabled, run } from './runtime.mjs'
import { readRepositories } from './repositories.mjs'
import { workerSettings } from './preview-domains.mjs'
import { trustedProxyDirective } from './proxy-trust.mjs'
import { verifyOriginCertificate } from './tls-health.mjs'
import { activeVersion, codeDirectory, imageName } from './releases.mjs'

const modulePath = fileURLToPath(import.meta.url)
const local = (root) => join(root, '.local')
const revisions = (root) => join(local(root), 'configurations')
const marker = (root) => join(local(root), 'active-config')
const pending = (root) => join(local(root), 'pending-config')
const files = ['.env', 'tls/fullchain.pem', 'tls/privkey.pem']
const revisionName = /^config-[A-Za-z0-9]+$/

export function activeConfig(root) {
  if (!stat(marker(root))) return undefined
  const name = readFileSync(marker(root), 'utf8').trim()
  if (!revisionName.test(name) || !stat(join(revisions(root), name))?.isDirectory()) {
    throw new Error('已启用的配置快照不可用')
  }
  return join(revisions(root), name)
}

export function serviceInvocation(root, config, args, version = activeVersion(root)?.current) {
  version = version?.stack ?? version
  const keyOwner = stat(join(config, 'tls', 'privkey.pem'))
  const code = codeDirectory(root, version)
  const tunnel = process.env.PRBEACON_PREVIEW_TUNNEL_ID
  const rootless = rootlessEnabled()
  const trustedProxies = trustedProxyDirective(readEnv(config).PREVIEW_CADDY_TRUSTED_PROXIES || '', Boolean(tunnel))
  const publish = process.env.PREVIEW_HTTPS_PUBLISH || readEnv(config).PREVIEW_HTTPS_PUBLISH
  const localPort = /^127\.0\.0\.1:([1-9]\d{0,4}):8443$/.exec(publish ?? '')?.[1]
  if (rootless && publish && (!localPort || Number(localPort) < 1024 || Number(localPort) > 65535)) {
    throw new Error('Rootless 回源端口必须绑定 127.0.0.1，端口范围为 1024–65535。')
  }
  if (tunnel && publish && !/^127\.0\.0\.1:[1-9]\d{0,4}:8443$/.test(publish)) {
    throw new Error('Cloudflare Tunnel 模式要求 HTTPS 仅绑定到 127.0.0.1。')
  }
  const env = {
    ...(rootless ? {
      PREVIEW_HTTPS_PUBLISH: publish || '127.0.0.1:8443:8443', PREVIEW_UID: '0', PREVIEW_GID: '0',
      ...(tunnel ? {} : { PREVIEW_DOMAIN_SOCKET: '' }),
    } : tunnel ? { PREVIEW_HTTPS_PUBLISH: publish || '127.0.0.1:443:8443' } : {}),
    PREVIEW_WORKER_DOMAINS: workerSettings() ? '1' : '0',
    PREVIEW_CONFIG_DIR: config,
    PREVIEW_CADDY_TRUSTED_PROXIES: trustedProxies,
    PREVIEW_REPOSITORY_ROOT_PATTERN: readEnv(config).PREVIEW_BASE_DOMAIN?.replace(/^preview\./, '').replaceAll('.', '[.]') || 'invalid[.]invalid',
    PREVIEW_REPOSITORY_ROOT: readEnv(config).PREVIEW_BASE_DOMAIN?.replace(/^preview\./, '') || 'invalid.invalid',
    PREVIEW_CODE_DIR: code,
    PREVIEW_PUBLISHER_IMAGE: version ? imageName(version.tag) : '',
    PREVIEW_CADDY_UID: String(rootless ? 0 : keyOwner?.uid ?? process.getuid()),
    PREVIEW_CADDY_GID: String(rootless ? 0 : keyOwner?.gid ?? process.getgid()),
  }
  const definition = code === root ? ['-f', 'compose.yaml']
    : ['--project-directory', root, '-f', join(code, 'compose.yaml'), '-f', join(code, 'compose.release.yaml')]
  return { command: 'docker', args: ['compose', '--env-file', join(config, '.env'), ...definition, ...args], cwd: root, env }
}

export function serviceCommand(root, config, args, version = activeVersion(root)?.current) {
  const invocation = serviceInvocation(root, config, args, version)
  return run(invocation.command, invocation.args, invocation.cwd, true, invocation.env)
}

function checkedConfig(root, config, version) {
  assertRootlessDocker()
  if (!files.every((file) => hasConfig(config, file))) throw new Error('请先保存配置和证书')
  const compose = JSON.parse(serviceCommand(root, config, ['config', '--format', 'json'], version))
  const legacy = compose.services?.publisher?.volumes?.some(({ target }) => target === '/run/config/owners.json')
  if (legacy ? !hasConfig(config, 'owners.json') : !hasConfig(config, 'repositories.json')) {
    throw new Error('请先登记允许发布的 GitHub 仓库 owner/repo。')
  }
  if (!legacy) readRepositories(config) // An explicit empty list disables every OIDC repository.
  prepareCertificate(config, certificateNames(config, readEnv(config)), undefined, run)
  if (rootlessEnabled()) {
    if (compose.services?.publisher?.user !== '0:0' || compose.services?.caddy?.user !== '0:0' ||
        compose.services?.dufs?.user !== '0:0' || stat(join(config, 'tls', 'privkey.pem'))?.uid !== process.getuid()) {
      throw new Error('Rootless 部署要求容器使用映射身份，证书由服务账号持有。')
    }
    const mapped = `${process.getuid()}:${process.getgid()}`
    prepareState(root, mapped, mapped)
  } else {
    prepareState(root, compose.services?.publisher?.user, compose.services?.caddy?.user)
  }
}

function start(root, config, build, version = activeVersion(root)?.current) {
  serviceCommand(root, config, ['up', '-d', build && !version ? '--build' : '--no-build',
    '--force-recreate', '--wait', '--wait-timeout', '90'], version)
  if (rootlessEnabled()) {
    // Older signed rollback bundles have TLS health but no proxy probe endpoint.
    const caddy = readFileSync(join(codeDirectory(root, version), 'Caddyfile'), 'utf8')
    verifyOriginCertificate(config, { checkProxy: Boolean(process.env.PRBEACON_PREVIEW_TUNNEL_ID) && caddy.includes('X-Prbeacon-Client-IP') })
  }
}

export function restartVersion(root, version) {
  const config = activeConfig(root) || root
  if (stat(pending(root))) throw new Error('有待恢复的配置，请先从发布配置页面恢复服务。')
  checkedConfig(root, config, version)
  start(root, config, false, version)
}

export function hasRunningVersionStack(root) {
  if (activeConfig(root)) return true
  if (!files.every((file) => hasConfig(root, file)) ||
      (!hasConfig(root, 'repositories.json') && !hasConfig(root, 'owners.json'))) return false
  return Boolean(serviceCommand(root, root, ['ps', '--status', 'running', '--services']).trim())
}

function recover(root, previous) {
  const { candidate, legacy } = JSON.parse(readFileSync(pending(root), 'utf8'))
  if (!revisionName.test(candidate)) throw new Error('待恢复的配置快照不可用')
  if (previous || legacy) start(root, previous || root, false)
  else serviceCommand(root, join(revisions(root), candidate), ['down'])
  rmSync(pending(root))
}

function activate(root, candidate, previous, build, verifyTls = false) {
  // Older installs have no validated snapshot. Try to bring them back using the root config.
  const legacy = !previous && hasRunningVersionStack(root)
  replaceFile(pending(root), JSON.stringify({ candidate: basename(candidate), legacy }), 0o600)
  try {
    start(root, candidate, build)
    if (verifyTls && !rootlessEnabled()) verifyOriginCertificate(candidate)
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
  if ((previous && !hasConfig(previous, 'repositories.json') && !hasConfig(previous, 'owners.json')) ||
      (!previous && stat(join(root, 'projects.json')))) {
    throw new Error('检测到旧版预览配置，请为公开预览使用独立部署目录。')
  }
  return previous
}

async function configure(root, mode, certificateInput) {
  const previous = checkDeploymentDirectory(root)
  if (mode === 'apply' && !hasConfig(root, 'repositories.json')) {
    throw new Error('启动上传服务前请先填写允许发布的 GitHub 仓库 owner/repo。')
  }
  if (stat(pending(root))) recover(root, previous)
  if (mode === 'restart') {
    checkedConfig(root, previous || root)
    start(root, previous || root, false)
    return '已使用生效中的配置重启，健康检查通过。'
  }
  const importing = mode === 'sync-certificate'
  const renewing = importing || mode === 'renew' || mode === 'renew-now'
  if (importing && !previous) throw new Error('请先启用部署配置，再同步 Certbot 证书。')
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
      if (importing) {
        let pair
        try { pair = JSON.parse(certificateInput) } catch { throw new Error('证书同步输入不是有效 JSON。') }
        const { chain, key } = pair || {}
        if (typeof chain !== 'string' || typeof key !== 'string') throw new Error('证书同步输入无效。')
        const oldChain = readFileSync(join(previous, 'tls/fullchain.pem'))
        if (Date.parse(new X509Certificate(chain).validTo) < Date.parse(new X509Certificate(oldChain).validTo)) {
          throw new Error('同步证书的到期时间早于当前证书。')
        }
        installCertificate(candidate, readEnv(candidate), chain, key)
        if (oldChain.equals(Buffer.from(chain)) && readFileSync(join(previous, 'tls/privkey.pem')).equals(Buffer.from(key))) return '证书未变化。'
      } else if (!await renewCertificate(root, candidate, readEnv(candidate), mode === 'renew-now')) return ('证书无需续期。' + draftStatus)
      saveRenewedCertificateStamp(candidate, previous)
    } else if (previous) {
      retainRenewedCertificate(candidate, previous)
    }
    if (!renewing) await verifyDraftDns(candidate, process.env.PR_PREVIEW_PUBLIC_IPV4)
    checkedConfig(root, candidate)
    applying = true
    activate(root, candidate, previous, !renewing, importing || rootlessEnabled())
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

// Load these in the active release, since the original Certbot launcher
// remains in place across upgrades. Never source the file as root.
export function certificateEnvironment(root, env = process.env) {
  const result = { ...env }
  try {
    const settings = parseEnv(readFileSync(join(local(root), 'admin.env'), 'utf8'))
    for (const name of ['PRBEACON_PREVIEW_TUNNEL_ID', 'PREVIEW_HTTPS_PUBLISH', 'DOCKER_CONFIG',
      'PRBEACON_WORKER_ACCOUNT_ID', 'PRBEACON_WORKER_SERVICE', 'PRBEACON_WORKER_SECRET']) {
      if (settings[name] && !result[name]) result[name] = settings[name]
    }
  } catch (error) { if (error.code !== 'ENOENT') throw error }
  return result
}

export function runDeployment(root, mode, certificateInput) {
  if (certificateInput !== undefined && (typeof certificateInput !== 'string' || Buffer.byteLength(certificateInput) > 128 * 1024)) {
    throw new Error('证书同步输入超过大小限制。')
  }
  mkdirSync(local(root), { recursive: true, mode: 0o700 })
  const lockOptions = mode === 'sync-certificate' ? ['-w', '120'] : ['-n']
  const result = spawnSync('flock', [...lockOptions, '-E', '75', join(local(root), 'deployment.lock'), process.execPath,
    modulePath, mode, root], {
    env: mode === 'sync-certificate' && process.getuid?.() ? certificateEnvironment(root) : process.env,
    encoding: 'utf8', input: certificateInput, stdio: ['pipe', 'pipe', 'inherit'],
  })
  if (result.error) throw result.error
  if (result.status === 75) throw new Error('已有部署或续期在运行，请稍后再试。')
  const message = result.stdout?.trim() || '部署任务意外结束。'
  if (result.status !== 0) throw new Error(message)
  return message
}

if (process.argv[1] && resolve(process.argv[1]) === modulePath) {
  const [, , mode, root] = process.argv
  try {
    if (!['apply', 'restart', 'renew', 'renew-now', 'prepare-certificate', 'sync-certificate'].includes(mode) || !root) throw new Error('Invalid deployment operation')
    let input
    if (mode === 'sync-certificate') {
      const chunks = []
      let size = 0
      for await (const chunk of process.stdin) {
        size += chunk.length
        if (size > 128 * 1024) throw new Error('证书同步输入超过大小限制。')
        chunks.push(chunk)
      }
      input = Buffer.concat(chunks).toString('utf8')
    }
    console.log(await configure(root, mode, input))
  } catch (error) {
    console.log(error.message)
    process.exitCode = 1
  }
}

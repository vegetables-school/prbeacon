import { spawnSync } from 'node:child_process'
import { accessSync, constants, chmodSync, chownSync, mkdirSync, readdirSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { stat } from './config.mjs'

const secretNames = ['PR_PREVIEW_GITHUB_TOKEN', 'PRBEACON_RELEASE_TOKEN']

export function rootlessEnabled() {
  return process.env.PRBEACON_ROOTLESS === '1'
}

export function dockerRuntime(args, env) {
  if (!rootlessEnabled()) return args
  const uid = process.getuid?.()
  if (process.platform !== 'linux' || !uid) throw new Error('Rootless 模式要求独立的 Linux 非 root 服务账号。')
  const socket = `/run/user/${uid}/docker.sock`
  const info = stat(socket)
  if (!info?.isSocket() || info.uid !== uid) throw new Error('未找到当前服务账号的 Rootless Docker socket。')
  let rootfulWritable = false
  try {
    accessSync('/run/docker.sock', constants.W_OK)
    rootfulWritable = true
  } catch (error) {
    if (!['EACCES', 'ENOENT', 'ENOTDIR', 'EPERM'].includes(error.code)) throw error
  }
  if (rootfulWritable) throw new Error('服务账号仍可访问 rootful Docker，请先撤销此权限。')
  delete env.DOCKER_CONTEXT
  delete env.DOCKER_HOST
  return ['--host', 'unix://' + socket, ...args]
}

export function assertRootlessDocker() {
  if (!rootlessEnabled()) return
  const env = { ...process.env }
  const args = dockerRuntime(['info', '--format', '{{json .SecurityOptions}}'], env)
  const result = spawnSync('docker', args, { env, encoding: 'utf8', timeout: 5000 })
  let security = []
  if (result.status === 0) {
    try { security = JSON.parse(result.stdout) } catch {}
  }
  if (!Array.isArray(security) || !security.includes('name=rootless')) {
    throw new Error('当前 Docker 守护进程未通过 Rootless 验证。')
  }
}

export function run(command, args, cwd, capture = false, extraEnv = {}) {
  const env = { ...process.env }
  for (const name of secretNames) delete env[name]
  Object.assign(env, extraEnv)
  const result = spawnSync(command, command === 'docker' ? dockerRuntime(args, env) : args, {
    cwd,
    env,
    encoding: 'utf8',
    stdio: capture ? ['inherit', 'pipe', 'inherit'] : 'inherit',
  })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${command} failed (exit ${result.status ?? result.signal})`)
  return result.stdout
}

export function checkout(directory, repository, token) {
  if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/.test(repository ?? '')) {
    throw new Error('Set --repository OWNER/REPO or PR_PREVIEW_REPOSITORY to the GitHub deployment repository.')
  }
  const originUrl = `https://github.com/${repository}.git`
  const destination = stat(directory)
  if (!destination || (destination.isDirectory() && readdirSync(directory).length === 0)) {
    mkdirSync(dirname(directory), { recursive: true })
    const helper = '!f() { if test "$1" = get; then printf "username=x-access-token\\npassword=%s\\n" "$PR_PREVIEW_GITHUB_TOKEN"; fi; }; f'
    const auth = token ? ['-c', 'credential.helper=', '-c', `credential.helper=${helper}`, '-c', 'http.followRedirects=false'] : []
    const env = token ? { PR_PREVIEW_GITHUB_TOKEN: token, GIT_TERMINAL_PROMPT: '0' } : {}
    run('git', [...auth, 'clone', '--depth', '1', '--branch', 'main', '--', originUrl, directory], undefined, false, env)
  }
  if (!stat(join(directory, '.git'))) {
    throw new Error(`Choose a new path or an existing service checkout: ${directory}`)
  }
  const origin = run('git', ['remote', 'get-url', 'origin'], directory, true).trim()
  const root = run('git', ['rev-parse', '--show-toplevel'], directory, true).trim()
  if ((origin !== originUrl && origin !== originUrl.slice(0, -4)) || realpathSync(root) !== realpathSync(directory)) {
    throw new Error(`Service checkout must have origin ${originUrl}`)
  }
}

export function prepareState(directory, publisher, caddy = `${process.getuid()}:${process.getgid()}`) {
  // The supervisor writes this directory and the publisher only reads it.
  const ratePolicy = join(directory, 'state', 'rate-policy')
  if (!stat(ratePolicy)) {
    mkdirSync(ratePolicy, { recursive: true, mode: 0o755 })
    chmodSync(ratePolicy, 0o755)
  }
  for (const [name, user, mode] of [
    ['public-incoming', publisher, 0o755], ['public', publisher, 0o755], ['visits', caddy, 0o700], ['repository-tls', caddy, 0o700],
    ['domain-provisioning', `${process.getuid()}:${process.getgid()}`, 0o755],
  ]) {
    const ids = /^(\d+):(\d+)$/.exec(user ?? '')
    if (!ids) throw new Error('Compose must specify the numeric UID and GID for ' + name)
    const [, uid, gid] = ids.map(Number)
    const path = join(directory, 'state', name)
    if (!stat(path)) {
      mkdirSync(path, { recursive: true, mode })
      const current = stat(path)
      const canSetOwner = process.getuid?.() === 0 || (process.getuid?.() === uid && process.getgroups?.().includes(gid))
      if (canSetOwner && (current.uid !== uid || current.gid !== gid)) chownSync(path, uid, gid)
    }
    const info = stat(path)
    if (!info.isDirectory() || info.uid !== uid || info.gid !== gid || (mode === 0o700 && (info.mode & 0o077) !== 0)) {
      throw new Error(`Expected ${path} to be a directory owned by ${uid}:${gid}. Check Compose UID/GID and directory permissions.`)
    }
  }
}

export const compose = ['compose', '--env-file', '.env', '-f', 'compose.yaml']

export function composeConfig(directory) {
  return JSON.parse(run('docker', [...compose, 'config', '--format', 'json'], directory, true))
}

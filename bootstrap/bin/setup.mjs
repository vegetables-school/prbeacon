import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { statfsSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { hasConfig, stat } from './config.mjs'
import { activeConfig, serviceCommand } from './deployment.mjs'
import { assertRootlessDocker, rootlessEnabled, run } from './runtime.mjs'

function adminUrl(port) {
  if (!/^\d{4,5}$/.test(port) || Number(port) < 1024 || Number(port) > 65535) {
    throw new Error('后台端口必须是 1024–65535。')
  }
  return `http://127.0.0.1:${Number(port)}`
}

function packaged(directory) {
  return ['bootstrap/bin/admin-service.mjs', 'bootstrap/admin-ui/dist/index.html']
    .every((relative) => stat(join(directory, relative))?.isFile())
}

function available(command, args) {
  return spawnSync(command, args, { stdio: 'ignore', timeout: 3000 }).status === 0
}

async function adminReady(url) {
  try {
    const response = await fetch(url + '/healthz', { redirect: 'error', signal: AbortSignal.timeout(1000) })
    const status = await response.json()
    return response.ok && Number.isSafeInteger(status.pid) && (status.sha === null || /^[a-f0-9]{40}$/.test(status.sha))
  } catch {
    return false
  }
}

export async function diagnose(directory, port) {
  const url = adminUrl(port)
  const bundled = packaged(directory)
  const checks = [{ state: bundled ? 'OK' : 'FAIL', name: '安装包', message: bundled ? directory : '缺少后台程序或构建产物。' }]
  if (!bundled) return checks
  checks.push({ state: 'INFO', name: 'Node.js', message: process.version })
  const safeExtraction = available('python3', ['-c', 'import tarfile; assert hasattr(tarfile, "data_filter")'])
  checks.push({ state: safeExtraction ? 'OK' : 'WARN', name: 'Python 安全解包',
    message: safeExtraction ? '已支持 tarfile.data_filter。' : '后台升级需要 Python 3.12+ 或支持安全解包过滤器的维护版本。' })
  const disk = statfsSync(directory)
  checks.push({ state: 'INFO', name: '可用磁盘', message: `${(disk.bavail * disk.bsize / 1024 ** 3).toFixed(1)} GiB` })
  for (const [name, command, args] of [['Docker Compose', 'docker', ['compose', 'version']], ['flock', 'flock', ['--version']]]) {
    const ready = available(command, args)
    checks.push({ state: ready ? 'OK' : 'WARN', name, message: ready ? '已安装' : '未检测到，公开发布或后台升级可能不可用。' })
  }
  if (rootlessEnabled()) {
    try {
      assertRootlessDocker()
      checks.push({ state: 'OK', name: 'Docker 守护进程权限', message: '已核实专用 Rootless socket，rootful socket 不可写。' })
    } catch (error) {
      checks.push({ state: 'FAIL', name: 'Docker 守护进程权限', message: error.message })
    }
  }
  const engine = !rootlessEnabled() && spawnSync('docker', ['info', '--format', '{{range .SecurityOptions}}{{println .}}{{end}}'],
    { encoding: 'utf8', timeout: 3000 })
  if (engine?.status === 0) {
    const rootless = engine.stdout.split(/\r?\n/).includes('name=rootless')
    checks.push({
      state: rootless ? 'OK' : 'WARN', name: 'Docker 守护进程权限',
      message: rootless ? '已启用 Rootless Docker。' : '后台可访问 rootful Docker。此权限可控制 Docker 所在宿主机。',
    })
  }
  const healthy = await adminReady(url)
  checks.push({ state: healthy ? 'OK' : 'FAIL', name: '本机后台', message: healthy ? `${url} 可访问` : `${url}/healthz 未通过` })
  try {
    const config = activeConfig(directory)
    if (!config) {
      checks.push({ state: 'INFO', name: '公开发布', message: hasConfig(directory, '.env') ? '配置尚未应用。' : '尚未配置，可先使用本机后台。' })
    } else {
      const running = new Set(serviceCommand(directory, config, ['ps', '--status', 'running', '--services']).trim().split(/\s+/))
      const missing = ['caddy', 'dufs', 'publisher'].filter((service) => !running.has(service))
      checks.push({ state: missing.length ? 'FAIL' : 'OK', name: '公开发布', message: missing.length ? `未运行：${missing.join('、')}` : 'Caddy、Dufs 和发布器正在运行。' })
    }
  } catch {
    checks.push({ state: 'FAIL', name: '公开发布', message: '无法读取部署配置或 Compose 状态，请查看服务日志。' })
  }
  return checks
}

export async function initializeAdmin(directory, values) {
  const url = adminUrl(values.port)
  if (!packaged(directory)) throw new Error('请在已解压的服务器安装包目录运行 init。')
  if (values.service) {
    run('sh', [join(directory, 'scripts/install-admin.sh'), directory, values['service-user'] || process.env.SUDO_USER || '',
      process.execPath, String(Number(values.port))])
    const deadline = Date.now() + 15_000
    do {
      if (await adminReady(url)) {
        console.log(`PRBeacon 本机后台 ${url}`)
        return
      }
      await delay(250)
    } while (Date.now() < deadline)
    throw new Error('后台尚未通过健康检查，请运行 doctor，并查看 journalctl -u prbeacon-admin。')
  }
  if (values['service-user']) throw new Error('--service-user 需要与 --service 一起使用。')
  console.log(`启动 PRBeacon 本机后台 ${url}`)
  const child = spawn(process.execPath, [join(directory, 'bootstrap/bin/admin-service.mjs'), '--dir', directory,
    '--port', values.port, '--bundle'], { stdio: 'inherit' })
  const stop = () => child.kill('SIGTERM')
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  try {
    const [code] = await once(child, 'exit')
    process.exitCode = code ?? 1
  } finally {
    process.removeListener('SIGTERM', stop)
    process.removeListener('SIGINT', stop)
  }
}

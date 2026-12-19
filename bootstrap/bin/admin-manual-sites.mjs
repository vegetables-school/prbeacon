import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { spawn } from 'node:child_process'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { activeConfig, serviceInvocation } from './deployment.mjs'
import { dockerRuntime } from './runtime.mjs'
import { listManualDomains, grantManualDomain } from './cloudflare-domains.mjs'
import { hostname } from './config.mjs'

export const maxManualUpload = 100 * 1024 * 1024
const label = '[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?'
const slugPattern = new RegExp(`^${label}(?:[.]${label})?$`)
const versionPattern = /^[a-f0-9]{32}-[a-f0-9]{64}$/

export function deploymentJobs(directory) {
  const file = join(directory, 'state/public/.preview-catalog/metadata.sqlite')
  const entry = lstatSync(file, { throwIfNoEntry: false })
  if (!entry) return []
  if (!entry.isFile()) throw new Error('部署数据库路径无效。')
  const db = new DatabaseSync(file, { readOnly: true, timeout: 1500 })
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='deployment_jobs'").get()) return []
    return db.prepare(`SELECT target,host,job,phase,message,created FROM deployment_jobs
      WHERE phase!='ready' ORDER BY created DESC`).all()
  } finally { db.close() }
}

export function manualArguments(operation, fields = {}) {
  if (!['retry', 'list', 'deleted', 'deploy', 'unpublish', 'reopen', 'delete'].includes(operation)) throw new RangeError('无效的站点操作。')
  const args = ['exec', '-T', 'publisher', 'python3', '-m', 'preview.manual', '/srv/preview/incoming', '/srv/preview/published', operation]
  if (['list', 'deleted'].includes(operation)) return args
  if (operation === 'retry') {
    if (!/^[a-f0-9]{32}$/.test(fields.slug ?? '')) throw new RangeError('无效的部署任务。')
    return [...args, '--slug', fields.slug]
  }
  if (!slugPattern.test(fields.slug ?? '') || (!versionPattern.test(fields.expected ?? '') && fields.expected !== '')) throw new RangeError('二级域名、地址标识或部署版本无效。')
  if (typeof fields.actor !== 'string' || !fields.actor || fields.actor.length > 254 || /[\x00-\x1f]/.test(fields.actor)) throw new RangeError('管理员身份无效。')
  args.push('--slug', fields.slug, '--expected', fields.expected, '--actor', fields.actor)
  if (operation === 'deploy') {
    try {
      hostname(fields.domain)
      hostname([...fields.slug.split('.').reverse(), fields.domain].join('.'))
    } catch { throw new RangeError('请选择有效的二级域名和地址标识。') }
    if (!Number.isSafeInteger(fields.length) || fields.length < 1 || fields.length > maxManualUpload) throw new RangeError('ZIP 最大为 100 MiB。')
    args.push('--domain', fields.domain, '--length', String(fields.length))
    if (fields.create) args.push('--create')
  }
  return args
}

export async function manualSiteCommand(directory, operation, fields = {}, input) {
  const config = activeConfig(directory)
  if (!config) throw new RangeError('请先配置通配 DNS、证书并启动预览服务。')
  if (operation === 'deploy') {
    const groups = listManualDomains(directory)
    if (typeof fields.slug === 'string' && !fields.slug.includes('.')) {
      if (groups.mode !== 'workers') throw new RangeError('单层地址需要启用 Workers。')
    } else if (!groups.domains.some(({ label }) => fields.slug?.split('.')[0] === label)) throw new RangeError('请先选择已创建的二级域名。')
    fields = { ...fields, domain: groups.rootDomain }
  }
  const args = manualArguments(operation, fields)
  const grant = operation === 'deploy' && grantManualDomain(directory, fields.slug, fields.domain)
  try {
    if (grant) args.push('--domain-ticket', grant.ticket)
    return await runManual(directory, config, args, fields, input)
  } catch (error) {
    throw grant?.error || error
  } finally { if (grant) grant.cancel() }
}

async function runManual(directory, config, args, fields, input) {
  const invocation = serviceInvocation(directory, config, args)
  const env = { ...process.env, ...invocation.env }
  delete env.PR_PREVIEW_GITHUB_TOKEN
  delete env.PRBEACON_RELEASE_TOKEN
  const child = spawn(invocation.command, dockerRuntime(invocation.args, env), {
    cwd: directory, env, stdio: ['pipe', 'pipe', 'pipe'],
  })
  let output = ''
  const complete = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code) => code === 0 ? resolve() : reject(new Error('站点操作未完成，请检查服务状态。')))
  })
  // Observe failures immediately, including while the browser is still uploading.
  complete.catch(() => {})
  const timer = setTimeout(() => child.kill('SIGKILL'), 120_000)
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    output += chunk.toString()
    if (output.length > 2 * 1024 * 1024) child.kill('SIGKILL')
  })
  child.stderr.resume()
  try {
    if (input) {
      let size = 0
      const limit = new Transform({ transform(chunk, encoding, callback) {
        size += chunk.length
        callback(size > fields.length || size > maxManualUpload ? new RangeError('ZIP 大小不匹配或超出限制。') : null, chunk)
      } })
      await pipeline(input, limit, child.stdin)
      if (size !== fields.length) throw new RangeError('ZIP 上传不完整。')
    } else child.stdin.end()
    await complete
    let result
    try { result = JSON.parse(output) } catch { throw new Error('无法读取站点操作结果。') }
    if (!result.ok) {
      const error = new RangeError(result.message || '站点操作失败。')
      if (result.status === 429) { error.status = 429; error.retryAfter = result.retryAfter }
      throw error
    }
    return result.result
  } finally {
    clearTimeout(timer)
    if (child.exitCode === null) child.kill('SIGKILL')
  }
}

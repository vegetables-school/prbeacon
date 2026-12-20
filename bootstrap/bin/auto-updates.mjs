import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { deploymentJobs } from './admin-manual-sites.mjs'
import { replaceFile, stat } from './config.mjs'
import { channelOf, readJson, versionPath } from './releases.mjs'

const defaults = { enabled: false, channel: 'stable', minutes: 10 }
const valid = p => ['stable', 'preview'].includes(p.channel) && [10, 15, 30, 60].includes(p.minutes)

export function updatePolicy(root, repository) {
  let p
  try { p = readJson(versionPath(root, 'auto-update')) }
  catch { return { ...defaults } }
  if (!repository || p?.repository !== repository || !valid(p)) return { ...defaults }
  return { enabled: p.enabled === true, channel: p.channel, minutes: p.minutes }
}

export function saveUpdatePolicy(root, repository, policy) {
  if (!repository || !valid(policy) || typeof policy.enabled !== 'boolean') throw new RangeError('自动更新设置无效。')
  const { enabled, channel, minutes } = policy
  replaceFile(versionPath(root, 'auto-update'), JSON.stringify({ repository, enabled, channel, minutes }), 0o600)
}

// Respect the upload receipts already written by the publisher. Abandoned
// reservations must not permanently prevent updates.
export function uploadsActive(root, now = Date.now()) {
  if (deploymentJobs(root).some(job => job.phase === 'waiting')) return true
  const incoming = join(root, 'state/public-incoming')
  if (!stat(incoming)) return false
  for (const repo of readdirSync(incoming, { withFileTypes: true })) {
    if (!repo.isDirectory() || !/^([0-9]+|manual)$/.test(repo.name)) continue
    const dir = join(incoming, repo.name, '.authorizations')
    if (!stat(dir)?.isDirectory()) continue
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const path = join(dir, entry.name)
      if (stat(join(path, 'done'))) continue
      const receipt = stat(join(path, 'processing')) || stat(join(path, 'put'))
      if (receipt && now - receipt.mtimeMs < 30 * 60_000) return true
    }
  }
  return false
}

export function automaticUpdates(root, { source, current, available, submit, clock = Date.now }) {
  const file = versionPath(root, 'auto-update-check')
  let timer
  let generation = 0
  let checking = false
  let nextAt = null
  function status() {
    const repository = source()?.repository
    let last
    try { last = readJson(file) }
    catch { last = { repository, message: '自动检测记录不可读，已暂停自动安装。' } }
    return { ...updatePolicy(root, repository), nextAt, checking,
      last: last?.repository === repository ? last : null }
  }
  function stop() {
    generation++
    clearInterval(timer)
    nextAt = null
  }
  function start() {
    stop()
    const { enabled, minutes } = updatePolicy(root, source()?.repository)
    if (!enabled) return
    const interval = minutes * 60_000
    nextAt = clock() + interval
    timer = setInterval(() => {
      nextAt = clock() + interval
      check().catch(() => console.error('无法执行自动更新检查。'))
    }, interval)
    timer.unref()
  }
  async function check() {
    if (checking) return
    const checker = source()
    const repository = checker?.repository
    const { enabled, channel } = updatePolicy(root, repository)
    if (!enabled) return
    const epoch = generation
    const validSource = () => epoch === generation && checker === source()
    const last = readJson(file)
    const result = { repository, channel, at: clock(), attempted: last?.repository === repository ? last.attempted : null }
    function record(message) {
      if (validSource()) replaceFile(file, JSON.stringify({ ...result, message }), 0o600)
    }
    checking = true
    try {
      if (!current || !available()) return record('后台忙或无法安装，稍后检查。')
      const candidate = await checker.latest(channel, current)
      if (!validSource()) return
      if (!candidate || candidate.sha === current.sha) return record('暂无新提交。')
      result.sha = candidate.sha
      if (candidate.comparison !== 'ahead' || candidate.behindBy !== 0 || !(candidate.aheadBy > 0) ||
          channelOf(candidate.tag) !== channel || candidate.signature?.size !== 64) {
        return record('未确认签名或提交先后，已跳过。')
      }
      if (result.attempted === candidate.tag) {
        const previous = readJson(versionPath(root, 'update-result'))
        if (previous?.phase !== 'deferred' || previous.deferredTag !== candidate.tag) {
          return record('该版本已尝试安装，请查看更新结果或手动重试。')
        }
      }
      if (!available() || uploadsActive(root)) return record('部署任务正在进行，稍后检查。')
      // Persist before IPC so a failed switch or process restart cannot loop.
      result.attempted = candidate.tag
      record('已提交安装。')
      submit({ ...candidate, repository, automatic: true })
    } catch {
      record('检查或提交失败，请检查更新源及服务状态。')
    } finally { checking = false }
  }
  return { status, start, stop, check }
}

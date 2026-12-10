import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { readAdminAccess } from './admin-access.mjs'
import { replaceFile, stat } from './config.mjs'

export function githubAdmin({ allowedUser, clientId }) {
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(allowedUser ?? '')) {
    throw new RangeError('请输入有效的 GitHub 管理员用户名。')
  }
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(clientId ?? '')) {
    throw new RangeError('请输入启用了 Device Flow 的 GitHub OAuth Client ID。')
  }
  return { allowedUser, clientId }
}

export function readAdminSettings(directory, name) {
  const path = join(directory, '.local', name + '.json')
  const file = stat(path)
  if (!file) return undefined
  if (!file.isFile() || (file.mode & 0o077) || file.size > 2048) throw new Error('管理设置文件权限或大小不正确。')
  return JSON.parse(readFileSync(path, 'utf8'))
}

export function saveAdminSettings(directory, name, value) {
  const state = join(directory, '.local')
  mkdirSync(state, { recursive: true, mode: 0o700 })
  replaceFile(join(state, name + '.json'), JSON.stringify(value) + '\n', 0o600)
}

export function importedAccess({ host, team, audience, email }) {
  const access = readAdminAccess({
    PRBEACON_ADMIN_HOST: host, PRBEACON_ACCESS_TEAM: team,
    PRBEACON_ACCESS_AUD: audience, PRBEACON_ACCESS_EMAIL: email,
  })
  if (!access) throw new RangeError('公网管理配置缺少 Access 设置。')
  return access
}

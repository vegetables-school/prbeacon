import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { hasConfig } from './config.mjs'

const ownerLogin = /^[a-z0-9][a-z0-9-]{0,38}$/i

function validateOwners(owners) {
  if (!Array.isArray(owners) || !owners.length || owners.some((owner) =>
    !owner || typeof owner.login !== 'string' || !ownerLogin.test(owner.login) ||
    !Number.isSafeInteger(owner.owner_id) || owner.owner_id <= 0)) {
    throw new Error('GitHub 所属方配置无效')
  }
  if (new Set(owners.map(({ owner_id }) => owner_id)).size !== owners.length) {
    throw new Error('同一个 GitHub 所属方只能登记一次')
  }
  return owners
}

export function readOwners(directory) {
  if (!hasConfig(directory, 'owners.json')) return []
  return validateOwners(JSON.parse(readFileSync(join(directory, 'owners.json'), 'utf8')))
}

export async function resolveOwners(input, previous = []) {
  const names = [...new Set(String(input || '').trim().split(/\s+/).filter(Boolean).map((name) => name.toLowerCase()))]
  if (!names.length || names.length > 50 || names.some((name) => !ownerLogin.test(name))) {
    throw new Error('请填写 GitHub 用户名或组织名，每行一个，最多 50 个')
  }
  const owners = []
  for (const name of names) {
    const stored = previous.find(({ login }) => login.toLowerCase() === name)
    if (stored) {
      owners.push(stored)
      continue
    }
    const response = await fetch(`https://api.github.com/users/${name}`, {
      headers: { Accept: 'application/vnd.github+json' },
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    })
    if (!response.ok) throw new Error(`无法读取 GitHub 所属方 ${name}（HTTP ${response.status}）`)
    const owner = await response.json()
    if (typeof owner.login !== 'string' || owner.login.toLowerCase() !== name ||
        !['User', 'Organization'].includes(owner.type) || !Number.isSafeInteger(owner.id) || owner.id <= 0) {
      throw new Error(`GitHub 未返回有效的用户或组织：${name}`)
    }
    owners.push({ login: owner.login, owner_id: owner.id })
  }
  return validateOwners(owners)
}

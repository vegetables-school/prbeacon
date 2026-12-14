import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { hasConfig } from './config.mjs'

export const repositoryName = /^[a-z0-9][a-z0-9-]{0,38}\/(?!\.{1,2}$)[a-z0-9_.-]{1,100}$/i

function validateRepositories(repositories) {
  if (!Array.isArray(repositories) || !repositories.length || repositories.length > 50 ||
      repositories.some((repo) => typeof repo?.name !== 'string' || !repositoryName.test(repo.name) ||
        Object.keys(repo).length !== 3 ||
        !Number.isSafeInteger(repo.repository_id) || repo.repository_id <= 0 ||
        !Number.isSafeInteger(repo.owner_id) || repo.owner_id <= 0) ||
      new Set(repositories.map(({ repository_id }) => repository_id)).size !== repositories.length ||
      new Set(repositories.map(({ name }) => name.toLowerCase())).size !== repositories.length) {
    throw new Error('GitHub 仓库白名单无效')
  }
  return repositories
}

export function readRepositories(directory) {
  if (!hasConfig(directory, 'repositories.json')) return []
  return validateRepositories(JSON.parse(readFileSync(join(directory, 'repositories.json'), 'utf8')))
}

export function repositoryAllowed(repositories, id, name, owner) {
  return typeof name === 'string' && repositories.some((entry) => entry.repository_id === id &&
    entry.owner_id === owner && entry.name.toLowerCase() === name.toLowerCase())
}

export async function resolveRepositories(input, previous = []) {
  const names = [...new Set(String(input || '').trim().split(/\s+/).filter(Boolean).map((name) => name.toLowerCase()))]
  if (!names.length || names.length > 50 || names.some((name) => !repositoryName.test(name))) {
    throw new Error('请填写 GitHub 仓库 owner/repo，每行一个，最多 50 个')
  }
  const repositories = []
  for (const name of names) {
    const stored = previous.find((repo) => repo.name.toLowerCase() === name)
    if (stored) {
      repositories.push(stored)
      continue
    }
    const response = await fetch(`https://api.github.com/repos/${name}`, {
      headers: { Accept: 'application/vnd.github+json' },
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    })
    if (!response.ok) throw new Error(`无法读取 GitHub 仓库 ${name}（HTTP ${response.status}）`)
    const repo = await response.json()
    if (typeof repo?.full_name !== 'string' || repo.full_name.toLowerCase() !== name ||
        repo.private !== false || repo.visibility !== 'public' || repo.disabled !== false) {
      throw new Error(`GitHub 未返回符合条件的公开仓库：${name}`)
    }
    repositories.push({ name: repo.full_name, repository_id: repo.id, owner_id: repo.owner?.id })
  }
  return validateRepositories(repositories)
}

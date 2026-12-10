import { chmodSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { replaceFile } from './config.mjs'

const defaults = JSON.parse(readFileSync(new URL('../../preview/limits.json', import.meta.url), 'utf8')).rateLimits
const policyPath = (root) => join(root, 'state', 'rate-policy', 'limits.json')
const valid = (value) => Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000

export function readRatePolicy(root) {
  let saved
  try {
    saved = JSON.parse(readFileSync(policyPath(root), 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
  }
  return Object.fromEntries(Object.entries(defaults).map(([key, fallback]) =>
    [key, valid(saved?.[key]) ? saved[key] : fallback]))
}

export function saveRatePolicy(root, fields) {
  const policy = Object.fromEntries(Object.keys(defaults).map((key) => {
    const value = fields[key] ?? ''
    if (!/^\d{1,7}$/.test(value) || !valid(Number(value))) {
      throw new Error('限额必须是 0 到 1000000 的整数，填 0 表示关闭。')
    }
    return [key, Number(value)]
  }))
  const path = policyPath(root)
  mkdirSync(dirname(path), { recursive: true, mode: 0o755 })
  chmodSync(dirname(path), 0o755)
  replaceFile(path, JSON.stringify(policy) + '\n', 0o644)
}

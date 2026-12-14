#!/usr/bin/env node
// Read secrets only from stdin; execute as the Rootless service user, never root.
import { readFileSync } from 'node:fs'
import { parseEnv } from 'node:util'
import { resolve, join } from 'node:path'
import { codeDirectory } from './releases.mjs'

if (!process.getuid?.()) throw new Error('证书同步必须以非 root 服务账号运行。')
if (process.argv.length !== 3) throw new Error('Usage: sync-certificate.mjs DEPLOYMENT_DIRECTORY < certificate.json')
const root = resolve(process.argv[2])
// Read service settings only after dropping root. Never source a writable file as root.
try {
  const settings = parseEnv(readFileSync(join(root, '.local/admin.env'), 'utf8'))
  for (const name of ['PRBEACON_PREVIEW_TUNNEL_ID', 'PREVIEW_HTTPS_PUBLISH', 'DOCKER_CONFIG']) {
    if (settings[name] && !process.env[name]) process.env[name] = settings[name]
  }
} catch (error) { if (error.code !== 'ENOENT') throw error }
const { runDeployment } = await import(join(codeDirectory(root), 'bootstrap/bin/deployment.mjs'))
let size = 0
const chunks = []
for await (const chunk of process.stdin) {
  size += chunk.length
  if (size > 128 * 1024) throw new Error('证书同步输入超过大小限制。')
  chunks.push(chunk)
}
console.log(runDeployment(root, 'sync-certificate', Buffer.concat(chunks).toString('utf8')))

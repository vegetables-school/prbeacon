#!/usr/bin/env node

import { readFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

import { certificateNames, hasConfig, importConfig, panelConfig, prepareCertificate, readEnv, stat, writePanelConfig } from './config.mjs'
import { readOwners, resolveOwners } from './owners.mjs'
import { checkout, run } from './runtime.mjs'
import { codeDirectory } from './releases.mjs'

function prompt(question, variable) {
  const provided = variable && process.env[variable]
  if (provided) return provided
  if (!process.stdin.isTTY) throw new Error(`Missing ${question}. Provide ${variable || '--domain'} for unattended init.`)
  const script = 'printf "%s: " "$1" >&2; IFS= read -r value || exit 1; printf "%s" "$value"'
  const answer = run('bash', ['-c', script, '--', question], undefined, true).trim()
  if (!answer) throw new Error(`Missing ${question}`)
  return answer
}

async function main() {
  const defaultDirectory = basename(process.argv[1]) === 'pr-preview.mjs' ? '/opt/caddy-dufs-preview' : '/opt/prbeacon'
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      'admin-user': { type: 'string' },
      repository: { type: 'string' },
      bundle: { type: 'boolean' },
      now: { type: 'boolean' },
      port: { type: 'string', default: '8941' },
      dir: { type: 'string' },
      service: { type: 'boolean' },
      'service-user': { type: 'string' },
      'config-dir': { type: 'string' },
      'certbot-config': { type: 'string' },
      domain: { type: 'string' },
      owners: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.help || !positionals.length) {
    console.log('Usage: prbeacon admin [--admin-user USER] [--dir DIR] [--bundle] [--port 8941]')
    console.log('       prbeacon reset-restored-sessions [--dir DIR]')
    console.log('       prbeacon recover-admin --admin-user USER [--dir DIR]')
    console.log('       prbeacon renew [--dir DIR] [--now]')
    console.log('       prbeacon init [--dir DIR] [--port 8941] [--service [--service-user USER]]')
    console.log('       prbeacon doctor [--dir DIR] [--port 8941]')
    console.log(`       prbeacon init-public --repository OWNER/REPO [--dir ${defaultDirectory}] [--domain example.com] [--owners "user org"] [--config-dir DIR] [--certbot-config FILE]`)
    console.log('PR_PREVIEW_ADMIN_USER and PR_PREVIEW_REPOSITORY can supply these options.')
    return
  }
  let [command] = positionals
  if (positionals.length !== 1 || !['admin', 'init', 'init-public', 'doctor', 'renew', 'recover-admin', 'reset-restored-sessions'].includes(command)) {
    throw new Error('Unknown command. Run prbeacon --help for usage.')
  }
  if (command === 'init' && [values.repository, values.domain, values.owners, values['config-dir'], values['certbot-config']].some(Boolean)) {
    if (values.service || values['service-user']) throw new Error('请分别初始化后台和公开发布。')
    command = 'init-public'
  }
  const directory = resolve(values.dir ?? (['init', 'doctor'].includes(command) ? process.cwd() : defaultDirectory))
  if (command === 'init' || command === 'doctor') {
    const { diagnose, initializeAdmin } = await import('./setup.mjs')
    if (command === 'doctor') {
      const checks = await diagnose(directory, values.port)
      for (const { state, name, message } of checks) console.log(`[${state}] ${name} ${message}`)
      if (checks.some(({ state }) => state === 'FAIL')) process.exitCode = 1
    } else {
      await initializeAdmin(directory, values)
    }
    return
  }
  if (positionals[0] === 'reset-restored-sessions') {
    if (!stat(join(directory, '.local', 'admin-identity', 'admin.sqlite'))) throw new Error('找不到已恢复的 Authy 数据库。')
    const { openAdminAccounts } = await import('./admin-accounts.mjs')
    const accounts = openAdminAccounts(directory)
    try {
      accounts.resetAfterRestore()
      console.log('已清除备份中的会话、旧邀请和未完成绑定。')
    } finally {
      accounts.close()
    }
    return
  }
  if (positionals[0] === 'recover-admin') {
    if (!process.stdout.isTTY) throw new Error('请从受信任的服务器交互式控制台执行，恢复码只显示一次。')
    const { openAdminAccounts } = await import('./admin-accounts.mjs')
    if (!values['admin-user'] || !stat(join(directory, '.local', 'admin-identity', 'admin.sqlite'))) {
      throw new Error('请指定现有 Authy 后台目录和所有者用户名。')
    }
    const accounts = openAdminAccounts(directory)
    try {
      console.log('一次性恢复码：' + accounts.consoleRecovery(values['admin-user']))
    } finally {
      accounts.close()
    }
    return
  }
  if (positionals[0] === 'renew') {
    const activeCode = codeDirectory(directory)
    if (activeCode !== directory && resolve(activeCode) !== resolve(fileURLToPath(new URL('../../', import.meta.url)))) {
      console.log(run(process.execPath, [join(activeCode, 'bootstrap/bin/prbeacon.mjs'), 'renew',
        '--dir', directory, ...(values.now ? ['--now'] : [])], undefined, true).trim())
      return
    }
    const { runDeployment } = await import('./deployment.mjs')
    console.log(runDeployment(directory, values.now ? 'renew-now' : 'renew'))
    return
  }
  const certbotConfig = values['certbot-config'] && resolve(values['certbot-config'])
  if (positionals[0] === 'admin') {
    const { readAdminAccess } = await import('./admin-access.mjs')
    const { serveAdmin } = await import('./admin.mjs')
    if (certbotConfig) throw new Error('请在管理后台的证书页面发起签发，无需 --certbot-config')
    const allowedUser = values['admin-user'] ?? process.env.PR_PREVIEW_ADMIN_USER
    const bundled = join(directory, 'bootstrap-admin.json')
    const bundledClientId = values.bundle && stat(bundled) && JSON.parse(readFileSync(bundled, 'utf8')).clientId
    const clientId = process.env.PR_PREVIEW_ADMIN_CLIENT_ID || bundledClientId || undefined
    serveAdmin({ directory, port: Number(values.port), bundle: values.bundle,
      access: readAdminAccess(), certificateEmail: process.env.PR_PREVIEW_CERTIFICATE_EMAIL,
      oauth: { clientId, allowedUser } })
    return
  }
  const source = values['config-dir'] && resolve(values['config-dir'])
  run('git', ['--version'])
  run('docker', ['compose', 'version'])
  const { checkDeploymentDirectory, runDeployment } = await import('./deployment.mjs')
  checkDeploymentDirectory(directory)
  checkout(directory, values.repository ?? process.env.PR_PREVIEW_REPOSITORY, process.env.PR_PREVIEW_GITHUB_TOKEN)
  importConfig(directory, source)
  let env = readEnv(directory)
  const existingOwners = readOwners(directory)
  if (!hasConfig(directory, '.env')) env = panelConfig(env, { previewDomain: values.domain || prompt('PR preview base domain') })
  if (!existingOwners.length || values.owners) {
    const owners = await resolveOwners(values.owners || prompt('GitHub users or organizations', 'PR_PREVIEW_GITHUB_OWNERS'), existingOwners)
    writePanelConfig(directory, env, owners)
  } else if (!hasConfig(directory, '.env')) {
    writePanelConfig(directory, env, existingOwners)
  }
  const names = certificateNames(directory, env)
  console.log(`Point these DNS records to your server: ${names.join(', ')}`)
  prepareCertificate(directory, names, certbotConfig, run)
  console.log(runDeployment(directory, 'apply'))
}

try {
  await main()
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}

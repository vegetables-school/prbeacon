#!/usr/bin/env node

import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

import { certificateNames, hasConfig, importConfig, panelConfig, prepareCertificate, readEnv, replaceFile, writePanelConfig } from './config.mjs'
import { readRepositories, resolveRepositories } from './repositories.mjs'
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
      repositories: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.help || !positionals.length) {
    console.log('Usage: prbeacon admin [--dir DIR] [--bundle] [--port 8941]')
    console.log('       prbeacon reset-restored-sessions [--dir DIR]')
    console.log('       prbeacon renew [--dir DIR] [--now]')
    console.log('       prbeacon init [--dir DIR] [--port 8941] [--service [--service-user USER]]')
    console.log('       prbeacon doctor [--dir DIR] [--port 8941]')
    console.log(`       prbeacon init-public --repository OWNER/REPO [--dir ${defaultDirectory}] [--domain example.com] [--repositories "owner/repo owner/other-repo"] [--config-dir DIR] [--certbot-config FILE]`)
    console.log('       prbeacon stage-repositories --dir DIR --repositories "owner/repo owner/other-repo"')
    console.log('PR_PREVIEW_REPOSITORY supplies the public deployment repository.')
    return
  }
  let [command] = positionals
  if (positionals.length !== 1 || !['admin', 'init', 'init-public', 'doctor', 'renew', 'reset-restored-sessions', 'stage-repositories'].includes(command)) {
    throw new Error('Unknown command. Run prbeacon --help for usage.')
  }
  if (command === 'init' && [values.repository, values.domain, values.repositories, values['config-dir'], values['certbot-config']].some(Boolean)) {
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
  if (command === 'stage-repositories') {
    const { activeConfig } = await import('./deployment.mjs')
    const active = activeConfig(directory) || directory
    if (!hasConfig(active, 'owners.json') || hasConfig(active, 'repositories.json')) {
      throw new Error('此命令仅用于首次迁移已有所属方配置，请在后台管理已启用的仓库白名单。')
    }
    const repositories = await resolveRepositories(values.repositories)
    const json = JSON.stringify(repositories, null, 2) + '\n'
    replaceFile(join(directory, 'repositories.json'), json, 0o644)
    if (active !== directory) replaceFile(join(active, 'repositories.json'), json, 0o644)
    console.log('仓库白名单已准备，升级后生效。')
    return
  }
  if (command === 'reset-restored-sessions') {
    const port = Number(values.port)
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('后台端口必须是 1024–65535。')
    const { clearAccessSession } = await import('./admin-access-login.mjs')
    clearAccessSession(directory, port)
    console.log('已清除备份中的 Cloudflare Access 后台会话。')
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
    const { serveAdmin } = await import('./admin.mjs')
    if (certbotConfig) throw new Error('请在管理后台的证书页面发起签发，无需 --certbot-config')
    serveAdmin({ directory, port: Number(values.port), bundle: values.bundle,
      certificateEmail: process.env.PR_PREVIEW_CERTIFICATE_EMAIL })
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
  const existingRepositories = readRepositories(directory)
  if (!hasConfig(directory, '.env')) env = panelConfig(env, { previewDomain: values.domain || prompt('PR preview base domain') })
  if (!existingRepositories.length || values.repositories) {
    const repositories = await resolveRepositories(values.repositories || prompt('Public GitHub repositories (owner/repo)', 'PR_PREVIEW_GITHUB_REPOSITORIES'), existingRepositories)
    writePanelConfig(directory, env, repositories)
  } else if (!hasConfig(directory, '.env')) {
    writePanelConfig(directory, env, existingRepositories)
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

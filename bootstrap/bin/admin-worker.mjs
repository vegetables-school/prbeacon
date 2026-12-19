import { saveCloudflare } from './cloudflare-domains.mjs'
import { managePreview } from './admin-previews.mjs'
import { hasConfig, panelConfig, readEnv, writePanelConfig } from './config.mjs'
import { readRepositories, resolveRepositories } from './repositories.mjs'
import { checkDeploymentDirectory, runDeployment } from './deployment.mjs'
import { saveRatePolicy } from './rate-policy.mjs'
import { saveRenewalAccount } from './renewal.mjs'
import { diagnose } from './setup.mjs'

async function execute({ action, directory, fields, certificateEmail, port }) {
  if (action === 'save-cloudflare') {
    await saveCloudflare(directory, fields)
    return '已保存。下次发布时自动配置仓库域名。'
  }
  if (action === 'save-rate-policy') {
    saveRatePolicy(directory, fields)
    return '限额已保存。'
  }
  if (action === 'manage-preview') return managePreview(directory, fields)

  if (action === 'save') {
    checkDeploymentDirectory(directory)
    const env = panelConfig(readEnv(directory), fields)
    const previousRepositories = readRepositories(directory)
    const repositories = fields.repositories === undefined ? previousRepositories : fields.repositories.trim() ? await resolveRepositories(fields.repositories, previousRepositories) : []
    writePanelConfig(directory, env, repositories)
    return repositories.length ? '配置已保存。证书就绪后可以应用配置并启动。'
      : '配置已保存。当前仅允许管理员手动部署，GitHub CI 上传已关闭。'
  }

  if (action === 'apply' || action === 'restart') return runDeployment(directory, action)
  if (action === 'status') {
    return { message: '运行诊断已完成。', diagnostics: await diagnose(directory, port) }
  }

  if (!hasConfig(directory, '.env')) {
    throw new Error('请先保存根域名')
  }
  const env = readEnv(directory)
  if (action === 'enable-renewal') {
    saveRenewalAccount(directory, env, certificateEmail, fields, process.env.PR_PREVIEW_PUBLIC_IPV4)
    return runDeployment(directory, 'prepare-certificate')
  }
  throw new Error('未知的操作')
}

process.once('message', async (request) => {
  let result
  try {
    const output = await execute(request)
    result = typeof output === 'string' ? { message: output } : output
  } catch (error) {
    result = { message: error.message, failed: true }
  }
  process.send(result, () => process.disconnect())
})

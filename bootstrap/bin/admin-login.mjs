import { randomBytes } from 'node:crypto'

export class GitHubLoginUnavailable extends Error {
  constructor() {
    super('暂时无法连接 GitHub，后台会自动重试。')
  }
}

async function githubFetch(url, options) {
  let response
  try {
    response = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(10_000) })
  } catch {
    throw new GitHubLoginUnavailable()
  }
  if (response.status === 429 || response.status >= 500) throw new GitHubLoginUnavailable()
  return response
}

async function github(path, fields) {
  const response = await githubFetch(`https://github.com/login/${path}`, {
    method: 'POST',
    headers: { Accept: 'application/json' },
    body: new URLSearchParams(fields),
  })
  const data = await response.json().catch(() => undefined)
  if (!data || (!response.ok && (response.status !== 400 || typeof data.error !== 'string'))) {
    throw new Error('GitHub 登录请求失败，请稍后重试。')
  }
  return data
}

export async function startLogin(clientId) {
  const data = await github('device/code', { client_id: clientId })
  if (data.error === 'device_flow_disabled') {
    throw new Error('请在此 GitHub OAuth App 的设置中启用 Device Flow。')
  }
  if (!data.device_code || !data.user_code || !Number.isSafeInteger(data.interval) || data.interval <= 0 ||
      !Number.isSafeInteger(data.expires_in) || data.expires_in <= 0 || data.expires_in > 1800) {
    throw new Error('GitHub 未返回有效的设备验证码，请检查 OAuth Client ID。')
  }
  return {
    key: randomBytes(32).toString('base64url'),
    code: data.device_code,
    userCode: data.user_code,
    expires: Date.now() + data.expires_in * 1000,
    interval: data.interval,
    next: Date.now() + data.interval * 1000,
    checking: false,
  }
}

export async function completeLogin(clientId, flow) {
  if (flow.checking || Date.now() < flow.next) return { wait: true }
  flow.checking = true
  try {
    if (!flow.accessToken) {
      const data = await github('oauth/access_token', {
        client_id: clientId, device_code: flow.code,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      })
      if (data.error === 'slow_down') flow.interval += 5
      if (data.error === 'authorization_pending' || data.error === 'slow_down') return { wait: true }
      if (data.error === 'access_denied') return { denied: true }
      if (!data.access_token) throw new Error('GitHub 未完成授权，请重新获取验证码。')
      // GitHub may already have consumed the device code when the profile request fails.
      flow.accessToken = data.access_token
    }
    const user = await githubFetch('https://api.github.com/user', {
      headers: { Authorization: `Bearer ${flow.accessToken}`, Accept: 'application/vnd.github+json' },
    })
    if (!user.ok) throw new Error('无法向 GitHub 确认登录账号，请重新登录。')
    const identity = await user.json()
    delete flow.accessToken
    return { user: identity.login }
  } finally {
    flow.next = Date.now() + flow.interval * 1000
    flow.checking = false
  }
}

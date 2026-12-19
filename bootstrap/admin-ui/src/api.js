export async function api(path, fields, requestOptions) {
  const options = requestOptions ?? (fields === undefined ? {} : { method: 'POST', body: new URLSearchParams(fields) })
  const response = await fetch(path, { ...options, redirect: 'manual' })
  if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
    throw new Error('后台请求被重定向。请重新打开管理后台并完成登录。')
  }
  const data = await response.json().catch(() => {
    let message = `后台返回了无法读取的响应（HTTP ${response.status}）。`
    if (response.status >= 500) message = `后台服务或代理暂时不可用（HTTP ${response.status}）。请稍后重试。`
    if (response.status === 401 || response.status === 403) message = '后台访问验证未通过。请重新打开管理后台并登录。'
    const error = new Error(message)
    error.status = response.status
    throw error
  })
  if (!response.ok) {
    const error = new Error(data.message || '请求失败。')
    error.status = response.status
    throw error
  }
  return data
}

export async function runJob(action, fields = {}) {
  await api(`/api/${action}`, fields)
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, 750))
    const config = await api('/api/config')
    if (config.busy) continue
    if (config.result?.failed) throw new Error(config.result.message)
    return config
  }
}

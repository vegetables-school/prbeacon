const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })

export function formatTime(value) {
  return value ? date.format(new Date(value)) : '—'
}

export function formatBytes(size) {
  if (size < 1024) return `${size} B`
  if (size < 1024 ** 2) return `${(size / 1024).toFixed(1)} KiB`
  if (size < 1024 ** 3) return `${(size / 1024 ** 2).toFixed(1)} MiB`
  return `${(size / 1024 ** 3).toFixed(2)} GiB`
}

export function formatCertificateQuota(used, limit) {
  if (used == null) return '未知'
  return limit > 0 ? `${used} / ${limit}` : `已使用 ${used} 张 · 配额未提供`
}

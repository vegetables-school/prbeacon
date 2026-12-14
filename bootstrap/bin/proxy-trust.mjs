import { isIP } from 'node:net'

// Only a static address list is accepted; never interpolate arbitrary Caddy syntax.
export function trustedProxyDirective(value = '', tunnel = false) {
  if (!value.trim()) {
    if (tunnel) throw new Error('Cloudflare Tunnel 必须配置 PREVIEW_CADDY_TRUSTED_PROXIES，填写 Caddy 实际看到的隧道回源 IP。')
    return ''
  }
  if (/[\r\n{}]/.test(value)) throw new Error('可信代理只能使用 trusted_proxies static IP/CIDR 列表。')
  const fields = value.trim().split(/\s+/)
  if (fields.shift() !== 'trusted_proxies' || fields.shift() !== 'static' || !fields.length || fields.length > 32) {
    throw new Error('可信代理只能使用 trusted_proxies static IP/CIDR 列表。')
  }
  for (const field of fields) {
    const parts = field.split('/')
    const family = isIP(parts[0])
    const bits = family === 4 ? 32 : 128
    const prefix = parts.length === 1 ? bits : Number(parts[1])
    if (!family || parts.length > 2 || (parts.length === 2 && !/^\d+$/.test(parts[1])) ||
        !Number.isInteger(prefix) || prefix > bits || prefix < (family === 4 ? 16 : 32) ||
        (tunnel && prefix !== bits)) {
      throw new Error('可信代理地址无效或范围过大；Tunnel 模式只允许明确的单个 IP（/32 或 /128）。')
    }
  }
  return 'trusted_proxies static ' + fields.join(' ')
}

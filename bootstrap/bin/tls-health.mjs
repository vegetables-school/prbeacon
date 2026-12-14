import { spawnSync } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { readEnv } from './config.mjs'

export function verifyOriginCertificate(config, { checkProxy = false } = {}) {
  const env = readEnv(config)
  const publish = process.env.PREVIEW_HTTPS_PUBLISH || env.PREVIEW_HTTPS_PUBLISH ||
    (process.env.PRBEACON_ROOTLESS === '1' ? '127.0.0.1:8443:8443' : '127.0.0.1:443:8443')
  const match = /^127\.0\.0\.1:([1-9]\d{0,4}):8443$/.exec(publish)
  if (!match || Number(match[1]) > 65535) throw new Error('证书同步要求回源端口仅绑定到 127.0.0.1。')
  const fingerprint = new X509Certificate(readFileSync(join(config, 'tls/fullchain.pem'))).fingerprint256
  // The candidate was already validated for expiry, SAN and private key. Check the
  // exact leaf served at the origin, including its SNI, rather than container liveness.
  const check = `
    const tls = require('node:tls')
    const [port, servername, fingerprint, proxyHost] = process.argv.slice(1)
    const socket = tls.connect({ host: '127.0.0.1', port: Number(port), servername, rejectUnauthorized: false }, () => {
      if (socket.getPeerCertificate().fingerprint256 !== fingerprint) process.exit(1)
      if (!proxyHost) { socket.destroy(); process.exit(0) }
      let response = ''
      socket.on('data', chunk => {
        response += chunk.toString()
        if (response.length > 16384) process.exit(1)
        if (response.includes('\\r\\n\\r\\n')) {
          const headers = response.toLowerCase()
          const valid = headers.startsWith('http/1.1 204 ') && headers.includes('\\r\\nx-prbeacon-client-ip: 203.0.113.254\\r\\n')
          socket.destroy()
          process.exit(valid ? 0 : 1)
        }
      })
      socket.write('HEAD /.well-known/prbeacon-edge HTTP/1.1\\r\\nHost: ' + proxyHost +
        '\\r\\nCF-Connecting-IP: 203.0.113.254\\r\\nConnection: close\\r\\n\\r\\n')
    })
    socket.on('error', () => process.exit(1))
    socket.on('end', () => process.exit(1))
    socket.setTimeout(5000, () => process.exit(1))
  `
  const proxyHost = checkProxy
    ? `prbeacon-edge-check.healthcheck.${env.PREVIEW_BASE_DOMAIN.replace(/^preview\./, '')}` : ''
  const result = spawnSync(process.execPath, ['-e', check, match[1], env.PREVIEW_UPLOAD_DOMAIN, fingerprint, proxyHost], {
    timeout: 7000, stdio: 'ignore',
  })
  if (result.error || result.status !== 0) throw new Error('回源 TLS 未加载同步后的证书，或可信代理未正确识别访客 IP；恢复上一份配置。')
}

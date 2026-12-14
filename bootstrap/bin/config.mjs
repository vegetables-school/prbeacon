import { createPrivateKey, X509Certificate } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { dirname, join } from 'node:path'
import { parseEnv } from 'node:util'

const files = new Map([
  ['.env', 0o600],
  ['repositories.json', 0o644],
  ['tls/fullchain.pem', 0o644],
  ['tls/privkey.pem', 0o600],
])

export function stat(path) {
  return lstatSync(path, { throwIfNoEntry: false })
}

function writeConfig(target, content, mode) {
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, content, { flag: 'wx', mode })
}

export function hasConfig(directory, file) {
  const target = join(directory, file)
  const info = stat(target)
  if (!info) return false
  if (!info.isFile() || !info.size) throw new Error(`Expected a nonempty file: ${target}`)
  if (files.get(file) === 0o600 && (info.mode & 0o077) !== 0) {
    throw new Error(`Restrict permissions to 600: ${target}`)
  }
  return true
}

export function importConfig(directory, source) {
  for (const [file, mode] of files) {
    if (hasConfig(directory, file) || !source || !stat(join(source, file))) continue
    const content = readFileSync(join(source, file))
    if (!content.length) throw new Error(`Empty configuration file: ${join(source, file)}`)
    writeConfig(join(directory, file), content, mode)
  }
}

const label = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?'
const domainPattern = new RegExp(`^(?:${label}\\.)+${label}$`)

export function hostname(value) {
  if (typeof value !== 'string' || value.length > 253 || !domainPattern.test(value)) {
    throw new Error('Use a lowercase DNS hostname without a protocol or trailing dot')
  }
  return value
}

export function certificateNames(directory, env) {
  return [hostname(env.PREVIEW_UPLOAD_DOMAIN), `*.${hostname(env.PREVIEW_BASE_DOMAIN)}`]
}

export function validateCertificate(chain, key, names) {
  const cert = new X509Certificate(chain)
  const now = Date.now()
  if (Date.parse(cert.validFrom) > now || Date.parse(cert.validTo) <= now) {
    throw new Error('TLS certificate is expired or not valid yet')
  }
  if (!cert.checkPrivateKey(createPrivateKey(key))) throw new Error('TLS certificate and private key do not match')
  const dnsNames = (cert.subjectAltName || '').toLowerCase().split(', ')
  for (const name of names) {
    const covered = name.startsWith('*.')
      ? dnsNames.includes(`dns:${name}`)
      : isIP(name) ? cert.checkIP(name) : cert.checkHost(name, { subject: 'never', partialWildcards: false })
    if (!covered) throw new Error(`TLS certificate does not cover ${name}`)
  }
  return cert
}

export function prepareCertificate(directory, names, certbotConfig, run) {
  const chain = 'tls/fullchain.pem'
  const key = 'tls/privkey.pem'
  const hasChain = hasConfig(directory, chain)
  const hasKey = hasConfig(directory, key)
  if (hasChain !== hasKey) throw new Error('Place both TLS files in tls/, or remove the incomplete pair before running init')
  if (hasChain) {
    validateCertificate(readFileSync(join(directory, chain)), readFileSync(join(directory, key)), names)
    return
  }

  const acmeDir = join(directory, '.local', 'certbot')
  const certName = 'pr-preview'
  mkdirSync(acmeDir, { mode: 0o700, recursive: true })
  const authenticator = certbotConfig ? ['--config', certbotConfig, '--non-interactive'] : ['--manual']
  console.log(`Requesting a certificate for ${names.join(', ')} via DNS-01.`)
  if (!certbotConfig) console.log('Add the TXT records shown by Certbot in your DNS console when prompted.')
  run('certbot', [
    'certonly', ...authenticator, '--preferred-challenges', 'dns', '--cert-name', certName,
    '--config-dir', acmeDir, '--work-dir', join(acmeDir, 'work'), '--logs-dir', join(acmeDir, 'logs'),
    ...names.flatMap((name) => ['-d', name]),
  ], directory)
  const issued = join(acmeDir, 'live', certName)
  const issuedChain = readFileSync(join(issued, 'fullchain.pem'))
  const issuedKey = readFileSync(join(issued, 'privkey.pem'))
  validateCertificate(issuedChain, issuedKey, names)
  writeConfig(join(directory, chain), issuedChain, files.get(chain))
  writeConfig(join(directory, key), issuedKey, files.get(key))
}

export function readEnv(directory) {
  return hasConfig(directory, '.env') ? parseEnv(readFileSync(join(directory, '.env'), 'utf8')) : {}
}

export function replaceFile(target, content, mode) {
  mkdirSync(dirname(target), { recursive: true })
  const temporary = mkdtempSync(join(dirname(target), '.configure-'))
  try {
    const replacement = join(temporary, 'value')
    writeConfig(replacement, content, mode)
    chmodSync(replacement, mode)
    renameSync(replacement, target)
  } finally {
    rmSync(temporary, { recursive: true, force: true })
  }
}

export function panelConfig(previous, input) {
  const rawPreview = (input.previewDomain || '').trim().toLowerCase()
  if (!rawPreview) throw new Error('请填写 PR 预览根域名。')
  const previewRoot = hostname(rawPreview)
  const domain = hostname((input.domain || '').trim().toLowerCase() || previewRoot)
  if (isIP(domain) || isIP(previewRoot)) throw new Error('请填写根域名')
  return {
    PREVIEW_ROOT_DOMAIN: domain,
    PREVIEW_UPLOAD_DOMAIN: hostname(`upload.${domain}`),
    PREVIEW_BASE_DOMAIN: hostname(`preview.${previewRoot}`),
    ...(previewRoot === domain ? {} : { PREVIEW_PUBLIC_ROOT_DOMAIN: previewRoot }),
    PREVIEW_UID: previous.PREVIEW_UID || process.getuid() || 1000,
    PREVIEW_GID: previous.PREVIEW_GID || process.getgid() || 1000,
    ...(previous.PREVIEW_HTTPS_PUBLISH ? { PREVIEW_HTTPS_PUBLISH: previous.PREVIEW_HTTPS_PUBLISH } : {}),
    ...(previous.PREVIEW_CADDY_TRUSTED_PROXIES ? { PREVIEW_CADDY_TRUSTED_PROXIES: previous.PREVIEW_CADDY_TRUSTED_PROXIES } : {}),
    ...(previous.PREVIEW_GITHUB_READ_TOKEN ? { PREVIEW_GITHUB_READ_TOKEN: previous.PREVIEW_GITHUB_READ_TOKEN } : {}),
  }
}

export function writePanelConfig(directory, env, repositories) {
  const values = Object.entries(env)
  if (values.some(([key, value]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || /[\r\n'\\]/.test(value))) {
    throw new Error('现有 .env 包含面板无法保留的自定义值')
  }
  replaceFile(join(directory, '.env'), values.map(([key, value]) => `${key}='${value}'\n`).join(''), 0o600)
  if (repositories.length) replaceFile(join(directory, 'repositories.json'), JSON.stringify(repositories, null, 2) + '\n', 0o644)
}

export function installCertificate(directory, env, chain, key) {
  validateCertificate(chain, key, certificateNames(directory, env))
  replaceFile(join(directory, 'tls/fullchain.pem'), chain, 0o644)
  replaceFile(join(directory, 'tls/privkey.pem'), key, 0o600)
}

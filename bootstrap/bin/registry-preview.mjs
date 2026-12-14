import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs'
import { isAbsolute } from 'node:path'

const registry = 'https://ghcr.io'
const imageManifest = 'application/vnd.oci.image.manifest.v1+json'
const packageType = 'application/vnd.prbeacon.preview.v1'
const digestPattern = /^sha256:[a-f0-9]{64}$/

function layer(layers, name, limit) {
  const matches = layers.filter((entry) => entry?.annotations?.['org.opencontainers.image.title'] === name)
  const [entry] = matches
  if (matches.length !== 1 || !digestPattern.test(entry.digest) ||
      !Number.isSafeInteger(entry.size) || entry.size < 1 || entry.size > limit) return null
  return { size: entry.size, digest: entry.digest.slice(7), registry: true }
}

const validUsername = (username) => /^[a-z0-9-]{1,39}$/i.test(username ?? '')
const validToken = (token) => typeof token === 'string' && /^[a-z0-9_]{1,1024}$/i.test(token)

export function formatRegistryCredentials(username, token) {
  if (!validUsername(username) || !validToken(token)) {
    throw new RangeError('请填写有效的 GitHub 用户名和 classic PAT。')
  }
  return username + '\n' + token + '\n'
}

function privateAuthorization({ username, tokenFile, managed }) {
  if ((!managed && !validUsername(username)) || !tokenFile || !isAbsolute(tokenFile)) {
    throw new Error('请在服务端配置有效的 GHCR 用户名和令牌文件绝对路径。')
  }
  let fd
  try {
    fd = openSync(tokenFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const file = fstatSync(fd)
    const limit = managed ? 1065 : 1025
    if (!file.isFile() || (file.mode & 0o077) !== 0 || file.size === 0 || file.size > limit) throw new Error()
    const buffer = Buffer.alloc(limit + 1)
    const size = readSync(fd, buffer)
    const content = buffer.toString('utf8', 0, size).trim()
    const fields = managed ? content.split('\n') : [username, content]
    if (size > limit || fields.length !== 2 || !validUsername(fields[0]) || !validToken(fields[1])) throw new Error()
    return 'Basic ' + Buffer.from(fields.join(':')).toString('base64')
  } catch {
    throw new Error('无法读取 GHCR 令牌文件。请检查文件内容、后台服务的读取权限及文件模式（0600 或 0400）。')
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

export function registryPreview(repository, request = fetch, credentials) {
  const name = repository.toLowerCase()
  const path = `${registry}/v2/${name}`
  const tokenUrl = registry + '/token?' + new URLSearchParams({ service: 'ghcr.io', scope: `repository:${name}:pull` })
  let cachedToken

  async function pullToken() {
    const response = await request(tokenUrl, {
      ...(credentials ? { headers: { Authorization: privateAuthorization(credentials) } } : {}),
      signal: AbortSignal.timeout(15_000), redirect: 'error',
    })
    if ([401, 403].includes(response.status)) {
      const guidance = credentials
        ? '请检查令牌有效期、read:packages 权限及账号对该私有包的读取权限。'
        : '私有包需要配置 GHCR 读取凭据。'
      throw new Error(`无法${credentials ? '' : '匿名'}读取 GHCR 预览包 ${name}（HTTP ${response.status}）。${guidance}`)
    }
    if (!response.ok) throw new Error(`GHCR 令牌查询失败（HTTP ${response.status}）。`)
    const { token } = await response.json()
    if (typeof token !== 'string' || !token) throw new Error('GHCR 未返回有效的拉取令牌。')
    return token
  }

  async function requestRegistry(resource, accept, timeout = 15_000, retry = true) {
    const tokenRequest = cachedToken ??= pullToken()
    const token = await tokenRequest.catch((error) => {
      if (cachedToken === tokenRequest) cachedToken = undefined
      throw error
    })
    const response = await request(path + resource, {
      headers: { Accept: accept, Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(timeout),
    })
    if (response.status === 401) {
      if (cachedToken === tokenRequest) cachedToken = undefined
      if (retry) {
        await response.body?.cancel()
        return requestRegistry(resource, accept, timeout, false)
      }
    }
    return response
  }

  return {
    async latest(arch) {
      // An explicit private check also verifies a token file that has just been rotated.
      if (credentials) cachedToken = undefined
      const response = await requestRegistry('/manifests/preview', imageManifest)
      if (response.status === 404) return null
      if (!response.ok) throw new Error(`GHCR 版本查询失败（HTTP ${response.status}）。`)
      const raw = await response.text()
      const manifestDigest = 'sha256:' + createHash('sha256').update(raw).digest('hex')
      const declared = response.headers.get('docker-content-digest')
      if (declared && declared !== manifestDigest) throw new Error('GHCR 版本清单的 SHA-256 校验不一致。')
      const manifest = JSON.parse(raw)
      if (manifest.schemaVersion !== 2 || manifest.mediaType !== imageManifest || manifest.artifactType !== packageType ||
          !Array.isArray(manifest.layers)) throw new Error('GHCR 预览包格式无效。')
      const bundle = layer(manifest.layers, 'prbeacon-server.tar.gz', 32 * 1024 ** 2)
      const image = layer(manifest.layers, `prbeacon-publisher-linux-${arch}.tar.gz`, 512 * 1024 ** 2)
      if (!bundle || !image) throw new Error('GHCR 预览包缺少当前架构的服务端产物。')
      const signature = layer(manifest.layers, 'prbeacon-release.sig', 64)
      const annotations = manifest.annotations ?? {}
      const sha = annotations['org.opencontainers.image.revision']
      return {
        tag: 'preview-' + sha, sha, bundle, image, signature, manifestDigest,
        publishedAt: annotations['org.opencontainers.image.created'],
        message: String(annotations['org.opencontainers.image.description'] ?? '').slice(0, 3000),
      }
    },
    asset(asset) {
      const digest = 'sha256:' + asset.digest
      if (!digestPattern.test(digest)) throw new Error('GHCR 产物摘要无效。')
      return requestRegistry('/blobs/' + digest, 'application/octet-stream', 10 * 60_000)
    },
  }
}

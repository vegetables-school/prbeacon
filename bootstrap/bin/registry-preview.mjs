import { createHash } from 'node:crypto'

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

export function registryPreview(repository, request = fetch) {
  const name = repository.toLowerCase()
  const path = `${registry}/v2/${name}`
  const tokenUrl = registry + '/token?' + new URLSearchParams({ service: 'ghcr.io', scope: `repository:${name}:pull` })
  let cachedToken

  async function requestRegistry(resource, accept, timeout = 15_000, retry = true) {
    if (!cachedToken) {
      cachedToken = (async () => {
        const response = await request(tokenUrl, { signal: AbortSignal.timeout(15_000), redirect: 'error' })
        if ([401, 403].includes(response.status)) {
          throw new Error(`无法匿名读取 GHCR 预览包 ${name}（HTTP ${response.status}）。请确认已发布包，并在 GitHub Packages 将其设为公开。`)
        }
        if (!response.ok) throw new Error(`GHCR 令牌查询失败（HTTP ${response.status}）。`)
        const { token } = await response.json()
        if (typeof token !== 'string' || !token) throw new Error('GHCR 未返回有效的匿名拉取令牌。')
        return token
      })().catch((error) => {
        cachedToken = undefined
        throw error
      })
    }
    const token = await cachedToken
    const response = await request(path + resource, {
      headers: { Accept: accept, Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(timeout),
    })
    if (response.status === 401) {
      if (await cachedToken === token) cachedToken = undefined
      if (retry) {
        await response.body?.cancel()
        return requestRegistry(resource, accept, timeout, false)
      }
    }
    return response
  }

  return {
    async latest(arch) {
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
      const annotations = manifest.annotations ?? {}
      const sha = annotations['org.opencontainers.image.revision']
      return {
        tag: 'preview-' + sha, sha, bundle, image, manifestDigest,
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

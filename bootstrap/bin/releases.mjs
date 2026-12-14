import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { replaceFile } from './config.mjs'
import { formatRegistryCredentials, registryPreview } from './registry-preview.mjs'

const shaPattern = /^[a-f0-9]{40}$/
const formalTag = /^v(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/
const previewTag = /^preview-[a-f0-9]{40}$/
const testTag = /^test-pr-[1-9]\d{0,9}-[a-f0-9]{40}$/
export const versionPath = (root, name) => join(root, '.local', name + '.json')
export const releaseDirectory = (root, tag) => join(root, '.local', 'releases', tag)
export const imageName = (tag) => 'prbeacon-publisher:' + tag

export function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

export function channelOf(tag) {
  return formalTag.test(tag) ? 'stable' : previewTag.test(tag) ? 'preview' : testTag.test(tag) ? 'test' : null
}

export function validateVersion(version) {
  const channel = version && channelOf(version.tag)
  if (!channel || !shaPattern.test(version.sha) || (channel !== 'stable' && !version.tag.endsWith('-' + version.sha))) {
    throw new Error('版本标识无效。')
  }
  return version
}

export function activeVersion(root) {
  return readJson(versionPath(root, 'installed-version'))
}

export function codeDirectory(root, version = activeVersion(root)?.current) {
  return version ? releaseDirectory(root, validateVersion(version).tag) : root
}

export function runningVersion(root) {
  const version = readJson(join(root, 'prbeacon-version.json'))
  return version ? validateVersion(version) : null
}

function releaseRepository(value) {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i.test(value) ||
      /\/\.{1,2}$/.test(value)) throw new RangeError('请填写 GitHub 仓库 OWNER/REPO。')
  return value
}

export function releaseSource(env = process.env) {
  const repository = env.PRBEACON_RELEASE_REPOSITORY
  if (!repository) return null
  const username = env.PRBEACON_GHCR_USERNAME?.trim()
  const tokenFile = env.PRBEACON_GHCR_TOKEN_FILE?.trim()
  return {
    repository: releaseRepository(repository),
    token: env.PRBEACON_RELEASE_TOKEN,
    ...(username || tokenFile ? { ghcr: { username, tokenFile } } : {}),
  }
}

export function configuredReleaseSource(root, env = process.env) {
  const fallback = releaseSource(env)
  const saved = readJson(versionPath(root, 'update-source'))
  const repository = saved ? releaseRepository(saved.repository) : fallback?.repository
  if (!repository) return null
  const defaults = fallback?.repository.toLowerCase() === repository.toLowerCase() ? fallback : { token: undefined }
  const tokenFile = managedRegistryPath(root, repository)
  return { ...defaults, repository, ...(existsSync(tokenFile) ? { ghcr: { managed: true, tokenFile } } : {}) }
}

function managedRegistryPath(root, repository) {
  const name = releaseRepository(repository).toLowerCase().replace('/', '@')
  return join(root, '.local', 'ghcr-' + name + '.credentials')
}

export function saveRegistryCredentials(root, repository, username, token) {
  const content = formatRegistryCredentials(username, token)
  mkdirSync(join(root, '.local'), { recursive: true, mode: 0o700 })
  replaceFile(managedRegistryPath(root, repository), content, 0o600)
}

export function saveReleaseSource(root, value) {
  const repository = value.trim()
  if (!repository) {
    rmSync(versionPath(root, 'update-source'), { force: true })
    return
  }
  releaseRepository(repository)
  mkdirSync(join(root, '.local'), { recursive: true, mode: 0o700 })
  replaceFile(versionPath(root, 'update-source'), JSON.stringify({ repository }) + '\n', 0o600)
}

export function releaseAsset(assets, name, limit) {
  const asset = assets?.find((entry) => entry.name === name && entry.state === 'uploaded')
  if (!asset || !Number.isSafeInteger(asset.id) || asset.id < 1 || !Number.isSafeInteger(asset.size) ||
      asset.size < 1 || asset.size > limit || !/^sha256:[a-f0-9]{64}$/.test(asset.digest)) return null
  return { id: asset.id, size: asset.size, digest: asset.digest.slice(7) }
}

function compareStable(current, tag) {
  const a = formalTag.exec(current).slice(1).map(Number)
  const b = formalTag.exec(tag).slice(1).map(Number)
  for (const [index, part] of b.entries()) {
    if (part !== a[index]) return part > a[index] ? 'ahead' : 'behind'
  }
  return 'same'
}

export function githubReleases(source, { request = fetch, arch = process.arch } = {}) {
  const endpoint = `https://api.github.com/repos/${source.repository}`
  const binaryArch = { x64: 'amd64', arm64: 'arm64' }[arch]
  const preview = registryPreview(source.repository, request, source.ghcr)
  const github = (path, accept = 'application/vnd.github+json', timeout = 15000) =>
    request(endpoint + path, {
      headers: { Accept: accept, ...(source.token ? { Authorization: `Bearer ${source.token}` } : {}) },
      signal: AbortSignal.timeout(timeout),
    })

  async function json(path, allowMissing = false) {
    const response = await github(path)
    if (allowMissing && response.status === 404) return null
    if (!response.ok) throw new Error(`GitHub 版本查询失败（HTTP ${response.status}）。`)
    return response.json()
  }

  async function compare(current, candidate, channel) {
    if (!current) return { comparison: 'unknown' }
    const versionOrder = channel === 'stable' && channelOf(current.tag) === 'stable'
      ? compareStable(current.tag, candidate.tag) : null
    if (current.sha === candidate.sha) return { comparison: versionOrder ?? 'same', aheadBy: 0, behindBy: 0 }
    const range = `${current.sha}...${candidate.sha}`
    const difference = await json(`/compare/${range}?per_page=1`, true).catch(() => null)
    const commitOrder = ['ahead', 'behind', 'identical', 'diverged'].includes(difference?.status)
      ? (difference.status === 'identical' ? 'same' : difference.status)
      : 'unknown'
    return {
      comparison: versionOrder ?? commitOrder,
      aheadBy: Number.isSafeInteger(difference?.ahead_by) ? difference.ahead_by : null,
      behindBy: Number.isSafeInteger(difference?.behind_by) ? difference.behind_by : null,
      compareUrl: difference ? `https://github.com/${source.repository}/compare/${range}` : null,
    }
  }

  async function latestStable() {
    const release = await json('/releases/latest', true)
    if (!release) return null
    const tag = release.tag_name
    if (channelOf(tag) !== 'stable' || release.draft || release.prerelease) return null
    const bundle = releaseAsset(release.assets, 'prbeacon-server.tar.gz', 32 * 1024 ** 2)
    const image = releaseAsset(release.assets, `prbeacon-publisher-linux-${binaryArch}.tar.gz`, 512 * 1024 ** 2)
    if (!bundle || !image) return null
    const signature = releaseAsset(release.assets, 'prbeacon-release.sig', 64)
    const commit = await json('/commits/' + tag)
    return {
      tag, sha: commit.sha, bundle, image, signature, publishedAt: release.published_at,
      message: String(commit.commit?.message ?? '').slice(0, 3000), notes: String(release.body ?? '').slice(0, 6000),
    }
  }

  async function latest(channel, current) {
    if (!['stable', 'preview'].includes(channel)) throw new Error('无效的发布渠道。')
    if (!binaryArch) throw new Error('当前 CPU 架构没有可安装的版本包。')
    const entry = channel === 'stable' ? await latestStable() : await preview.latest(binaryArch)
    if (!entry) return null
    const version = validateVersion(entry)
    return {
      ...version, ...await compare(current, version, channel),
      commitUrl: `https://github.com/${source.repository}/commit/${version.sha}`,
    }
  }

  async function testArtifact(pr, sha, repositoryId) {
    const name = `prbeacon-install-pr-${pr}-${sha}`
    let latest
    let page = 1
    for (;;) {
      const params = new URLSearchParams({ name, per_page: '100', page: String(page++) })
      const response = await github('/actions/artifacts?' + params)
      if (!response.ok) throw new Error(`GitHub 安装包查询失败（HTTP ${response.status}）。`)
      const { artifacts } = await response.json()
      if (!Array.isArray(artifacts)) throw new Error('GitHub 返回了无效的安装包列表。')
      for (const artifact of artifacts) {
        const run = artifact?.workflow_run
        const created = Date.parse(artifact?.created_at)
        if (artifact?.name !== name || artifact.expired !== false || !(Date.parse(artifact.expires_at) > Date.now()) ||
            !Number.isFinite(created) || !Number.isSafeInteger(artifact.id) || artifact.id < 1 ||
            !Number.isSafeInteger(run?.id) || run.id < 1 || run.head_sha !== sha || run.repository_id !== repositoryId) continue
        if (!latest || created > Date.parse(latest.createdAt) ||
            (created === Date.parse(latest.createdAt) && artifact.id > latest.id)) {
          latest = { id: artifact.id, createdAt: artifact.created_at, expiresAt: artifact.expires_at,
            url: `https://github.com/${source.repository}/actions/runs/${run.id}/artifacts/${artifact.id}` }
        }
      }
      if (!/rel="next"/.test(response.headers.get('link') ?? '')) return latest ?? null
    }
  }

  async function testBuilds(page) {
    const response = await github(`/pulls?state=open&per_page=10&page=${page}`)
    if (!response.ok) throw new Error(`GitHub 开放 PR 查询失败（HTTP ${response.status}）。`)
    const entries = await response.json()
    if (!Array.isArray(entries)) throw new Error('GitHub 返回了无效的 PR 列表。')
    const pulls = await Promise.all(entries.map(async (pull) => {
      const { number, title, head, base } = pull ?? {}
      const repository = base?.repo
      if (!/^[1-9]\d{0,9}$/.test(number ?? '') || typeof title !== 'string' ||
          !shaPattern.test(head?.sha ?? '') || !Number.isSafeInteger(repository?.id) ||
          repository.full_name?.toLowerCase() !== source.repository.toLowerCase()) {
        throw new Error('GitHub 返回了无法核实的开放 PR。')
      }
      const sha = head.sha
      const artifact = await testArtifact(number, sha, repository.id)
        .then((build) => ({ build }), (error) => ({ error: error.message }))
      return { number, title, sha, url: `https://github.com/${source.repository}/pull/${number}`, ...artifact }
    }))
    return { pulls, page, hasNext: /rel="next"/.test(response.headers.get('link') ?? '') }
  }

  return {
    repository: source.repository, latest, testBuilds,
    asset: (asset) => asset.registry ? preview.asset(asset)
      : github('/releases/assets/' + asset.id, 'application/octet-stream', 10 * 60 * 1000),
  }
}

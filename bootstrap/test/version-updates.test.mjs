import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { cpSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { serviceInvocation } from '../bin/deployment.mjs'
import { activeVersion, configuredReleaseSource, githubReleases, imageName, readJson, releaseDirectory, saveRegistryCredentials, saveReleaseSource, validateVersion, versionPath } from '../bin/releases.mjs'
import { activateRelease, downloadAsset, recoverInterruptedUpdate, releaseSignaturePayload, stageRelease } from '../bin/update-install.mjs'

const sha = 'a'.repeat(40)
const oldSha = 'b'.repeat(40)
const stable = { tag: 'v1.2.0', sha }
const preview = { tag: 'preview-' + sha, sha }
const oldVersion = { tag: 'v1.1.0', sha: oldSha }
const sha256 = (value) => createHash('sha256').update(value).digest('hex')

function temporary(t) {
  const root = mkdtempSync(join(tmpdir(), 'prbeacon-update-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, '.local'))
  return root
}

function fixtureRelease(tag, prerelease, complete = true) {
  const asset = (name, id) => ({ name, id, state: 'uploaded', size: 10, digest: 'sha256:' + 'd'.repeat(64) })
  const bundle = asset('prbeacon-server.tar.gz', 1)
  return {
    tag_name: tag, prerelease, published_at: '2026-01-01T00:00:00Z', body: 'Release notes',
    assets: complete ? [bundle, asset('prbeacon-publisher-linux-amd64.tar.gz', 2)] : [bundle],
  }
}

test('persists a repository override without sending the original repository token to it', (t) => {
  const root = temporary(t)
  const env = { PRBEACON_RELEASE_REPOSITORY: 'sample/prbeacon', PRBEACON_RELEASE_TOKEN: 'fixture' }
  assert.equal(configuredReleaseSource(root, env).token, 'fixture')
  saveReleaseSource(root, ' another/prbeacon ')
  assert.deepEqual(configuredReleaseSource(root, env), { repository: 'another/prbeacon', token: undefined })
  assert.throws(() => saveReleaseSource(root, 'sample/..'), RangeError)
  assert.throws(() => saveReleaseSource(root, 'https://github.com/sample/prbeacon'), RangeError)
  assert.equal(configuredReleaseSource(root, env).repository, 'another/prbeacon')
  saveReleaseSource(root, '')
  assert.deepEqual(configuredReleaseSource(root, env), { repository: 'sample/prbeacon', token: 'fixture' })
  assert.equal(configuredReleaseSource(root, {}), null)
})

test('scopes private GHCR credentials to the configured release repository', (t) => {
  const root = temporary(t)
  const ghcr = { username: 'package-reader', tokenFile: join(root, 'ghcr.token') }
  const env = {
    PRBEACON_RELEASE_REPOSITORY: 'sample/prbeacon',
    PRBEACON_GHCR_USERNAME: ghcr.username, PRBEACON_GHCR_TOKEN_FILE: ghcr.tokenFile,
  }
  assert.deepEqual(configuredReleaseSource(root, env).ghcr, ghcr)
  saveReleaseSource(root, 'Sample/PRBeacon')
  assert.deepEqual(configuredReleaseSource(root, env).ghcr, ghcr)
  saveRegistryCredentials(root, 'Sample/PRBeacon', 'fixture-reader', 'ghp_fixture')
  const managed = configuredReleaseSource(root, env).ghcr
  assert.equal(managed.managed, true)
  assert.notEqual(managed.tokenFile, ghcr.tokenFile)
  saveReleaseSource(root, 'another/prbeacon')
  assert.equal(configuredReleaseSource(root, env).ghcr, undefined)
  saveReleaseSource(root, '')
  assert.deepEqual(configuredReleaseSource(root, env).ghcr, managed)
})

test('distinguishes a denied GHCR pull from an absent preview build', async () => {
  const repository = 'sample/prbeacon'
  const denied = githubReleases({ repository }, { request: async () => new Response('', { status: 401 }) })
  await assert.rejects(denied.latest('preview'), /无法匿名读取 GHCR 预览包 sample\/prbeacon.*401/)
  const absent = githubReleases({ repository }, { request: async (url) => url.includes('/token?')
    ? Response.json({ token: 'fixture' }) : new Response('', { status: 404 }) })
  assert.equal(await absent.latest('preview'), null)
})

test('reads formal releases and GHCR previews using separate credentials and fixed blob digests', async () => {
  const requests = []
  let badDigest = false
  const { assets } = fixtureRelease(preview.tag, true)
  const manifest = JSON.stringify({
    schemaVersion: 2, mediaType: 'application/vnd.oci.image.manifest.v1+json',
    artifactType: 'application/vnd.prbeacon.preview.v1',
    annotations: { 'org.opencontainers.image.revision': sha, 'org.opencontainers.image.description': 'Update note' },
    layers: assets.map(({ name, digest, size }) => ({ digest, size, annotations: { 'org.opencontainers.image.title': name } })),
  })
  const source = githubReleases({ repository: 'example-org/prbeacon', token: 'fixture-token' }, {
    arch: 'x64',
    request: async (url, { headers } = {}) => {
      const address = new URL(url)
      if (address.host === 'ghcr.io') {
        if (address.pathname === '/token') {
          assert.equal(headers, undefined)
          assert.equal(address.searchParams.get('scope'), 'repository:example-org/prbeacon:pull')
          return Response.json({ token: 'anonymous-fixture' })
        }
        assert.equal(headers.Authorization, 'Bearer anonymous-fixture')
        if (address.pathname === '/v2/example-org/prbeacon/manifests/preview') {
          const digest = badDigest ? '0'.repeat(64) : sha256(manifest)
          return new Response(manifest, { headers: { 'docker-content-digest': 'sha256:' + digest } })
        }
        assert.equal(address.pathname, '/v2/example-org/prbeacon/blobs/' + assets[0].digest)
        return new Response('preview bundle')
      }
      assert.equal(headers.Authorization, 'Bearer fixture-token')
      const path = address.pathname.split('/').slice(4).join('/')
      requests.push(path)
      if (path === 'releases/latest') return Response.json(fixtureRelease(stable.tag, false))
      if (path.startsWith('commits/')) return Response.json({ sha, commit: { message: 'Update note' } })
      if (path.startsWith('compare/')) return Response.json({ status: 'diverged', ahead_by: 3, behind_by: 2 })
      throw new Error('unexpected GitHub path')
    },
  })

  const formal = await source.latest('stable', oldVersion)
  assert.equal(formal.tag, stable.tag)
  assert.equal(formal.comparison, 'ahead')
  assert.deepEqual(requests, ['releases/latest', 'commits/v1.2.0', 'compare/' + oldSha + '...' + sha])
  assert.equal((await source.latest('stable', { tag: 'v2.0.0', sha: oldSha })).comparison, 'behind')

  const manual = await source.latest('preview', oldVersion)
  assert.equal(manual.tag, preview.tag)
  assert.equal(manual.comparison, 'diverged')
  assert.equal(manual.aheadBy, 3)
  assert.equal(manual.behindBy, 2)
  assert.equal(manual.message, 'Update note')
  assert.equal(manual.manifestDigest, 'sha256:' + sha256(manifest))
  assert.equal(await (await source.asset(manual.bundle)).text(), 'preview bundle')
  assert.equal(manual.commitUrl, 'https://github.com/example-org/prbeacon/commit/' + sha)
  assert.equal((await source.latest('preview', stable)).comparison, 'same')
  assert.equal(requests.includes('releases'), false)
  badDigest = true
  await assert.rejects(source.latest('preview', oldVersion), /校验不一致/)
})

test('authenticates private GHCR reads, reloads rotated credentials and reports errors without exposing secrets', async (t) => {
  const root = temporary(t)
  const tokenFile = join(root, 'ghcr.token')
  const account = 'package-reader'
  const secret = 'ghp_fixture'
  let expected = secret
  let exchanges = 0
  writeFileSync(tokenFile, secret + '\n', { mode: 0o600 })
  const payload = Buffer.from('private bundle')
  const manifest = JSON.stringify({
    schemaVersion: 2, mediaType: 'application/vnd.oci.image.manifest.v1+json',
    artifactType: 'application/vnd.prbeacon.preview.v1',
    annotations: { 'org.opencontainers.image.revision': sha },
    layers: ['prbeacon-server.tar.gz', 'prbeacon-publisher-linux-amd64.tar.gz'].map((name) => ({
      digest: 'sha256:' + sha256(payload), size: payload.length,
      annotations: { 'org.opencontainers.image.title': name },
    })),
  })
  const source = githubReleases({ repository: 'sample/prbeacon', token: 'release-api-only',
    ghcr: { username: account, tokenFile } }, {
    arch: 'x64',
    request: async (url, options) => {
      const address = new URL(url)
      const authorization = options.headers.Authorization
      if (address.hostname === 'api.github.com') {
        assert.equal(authorization, 'Bearer release-api-only')
        return new Response('', { status: 404 })
      }
      assert.equal(address.hostname, 'ghcr.io')
      if (address.pathname === '/token') {
        assert.equal(options.redirect, 'error')
        assert.equal(address.searchParams.get('scope'), 'repository:sample/prbeacon:pull')
        exchanges++
        return authorization === 'Basic ' + Buffer.from(account + ':' + expected).toString('base64')
          ? Response.json({ token: 'short-lived-registry-token' })
          : new Response(secret, { status: 403 })
      }
      assert.equal(authorization, 'Bearer short-lived-registry-token')
      if (address.pathname.endsWith('/manifests/preview')) {
        return new Response(manifest, { headers: { 'docker-content-digest': 'sha256:' + sha256(manifest) } })
      }
      assert.equal(address.pathname, '/v2/sample/prbeacon/blobs/sha256:' + sha256(payload))
      return new Response(payload)
    },
  })
  assert.equal(await source.latest('stable'), null)
  const candidate = await source.latest('preview')
  assert.equal(candidate.tag, preview.tag)
  await downloadAsset(source, candidate.bundle, join(root, 'downloaded'))
  assert.deepEqual(readFileSync(join(root, 'downloaded')), payload)
  assert.equal(exchanges, 1)

  expected = 'ghp_rotated'
  await assert.rejects(source.latest('preview'), (error) =>
    /HTTP 403.*read:packages/.test(error.message) && !error.message.includes(secret))
  writeFileSync(tokenFile, expected)
  assert.equal((await source.latest('preview')).sha, sha)
  assert.equal(exchanges, 3)
  chmodSync(tokenFile, 0o644)
  await assert.rejects(source.latest('preview'), /无法读取 GHCR 令牌文件/)
  rmSync(tokenFile)
  symlinkSync(join(root, 'downloaded'), tokenFile)
  await assert.rejects(source.latest('preview'), /无法读取 GHCR 令牌文件/)
  assert.equal(exchanges, 3)
})

test('lists the newest matching PR installation archive and excludes stale or expired builds', async () => {
  const repository = 'sample/prbeacon'
  const pr = (number) => ({ number, title: `PR ${number}`, head: { sha }, base: { repo: { id: 101, full_name: repository } } })
  const now = Date.now()
  const artifact = (id, fields = {}) => ({
    id, name: `prbeacon-install-pr-4-${sha}`, expired: false,
    created_at: new Date(now + id).toISOString(), expires_at: new Date(now + 86400_000).toISOString(),
    workflow_run: { id: 400, repository_id: 101, head_sha: sha },
    ...fields,
  })
  const source = githubReleases({ repository }, {
    request: async (input) => {
      const url = new URL(input)
      if (url.pathname.endsWith('/pulls')) {
        assert.equal(url.searchParams.get('state'), 'open')
        if (url.searchParams.get('page') === '2') return Response.json([])
        return Response.json([pr(4), pr(5), pr(6)], { headers: { link: '<next>; rel="next"' } })
      }
      assert.equal(url.pathname, '/repos/sample/prbeacon/actions/artifacts')
      switch (url.searchParams.get('name')) {
        case `prbeacon-install-pr-4-${sha}`:
          return Response.json({ artifacts: [
            artifact(1), artifact(2), artifact(3, { workflow_run: { id: 400, repository_id: 101, head_sha: oldSha } }),
            artifact(4, { expired: true }), artifact(5, { expires_at: new Date(now - 1000).toISOString() }),
            artifact(6, { name: `prbeacon-install-pr-4-${oldSha}` }),
            artifact(7, { workflow_run: { id: 400, repository_id: 102, head_sha: sha } }),
          ] })
        case `prbeacon-install-pr-5-${sha}`: return Response.json({ artifacts: [] })
        case `prbeacon-install-pr-6-${sha}`: return new Response('', { status: 403 })
        default: assert.fail('Unexpected artifact name')
      }
    },
  })
  const { pulls, page, hasNext } = await source.testBuilds(1)
  assert.equal(page, 1)
  assert.equal(hasNext, true)
  assert.equal(pulls[0].build.url, 'https://github.com/sample/prbeacon/actions/runs/400/artifacts/2')
  assert.equal(pulls[1].build, null)
  assert.match(pulls[2].error, /HTTP 403/)
  assert.deepEqual(await source.testBuilds(2), { pulls: [], page: 2, hasNext: false })
  assert.deepEqual(validateVersion({ tag: 'test-pr-4-' + sha, sha }), { tag: 'test-pr-4-' + sha, sha })
  assert.throws(() => validateVersion({ tag: 'test-pr-4-' + oldSha, sha }), /版本标识/)
  await assert.rejects(source.latest('test'), /发布渠道/)
})

test('streams and verifies both asset length and SHA-256', async (t) => {
  const root = temporary(t)
  const expected = Buffer.from('bundle')
  const asset = { size: expected.length, digest: sha256(expected) }
  const source = { asset: async () => new Response(expected) }
  await downloadAsset(source, asset, join(root, 'verified'))
  assert.deepEqual(readFileSync(join(root, 'verified')), expected)
  await assert.rejects(downloadAsset(source, { ...asset, digest: '0'.repeat(64) }, join(root, 'wrong')), /校验不一致/)
  await assert.rejects(downloadAsset(source, { ...asset, size: 1 }, join(root, 'too-big')), /超过声明大小/)
})

test('stages a matching bundle and publisher image and rejects a mismatched commit', async (t) => {
  const root = temporary(t)
  const input = join(root, 'package')
  mkdirSync(join(input, 'bootstrap/bin'), { recursive: true })
  mkdirSync(join(input, 'bootstrap/admin-ui/dist'), { recursive: true })
  const paths = ['compose.yaml', 'compose.release.yaml', 'Caddyfile', 'Caddyfile.routes',
    'bootstrap/bin/prbeacon.mjs', 'bootstrap/admin-ui/dist/index.html']
  for (const file of paths) writeFileSync(join(input, file), 'fixture')
  writeFileSync(join(input, 'prbeacon-version.json'), JSON.stringify({ ...stable, publisherUpdateProtocol: 1 }))
  const archive = join(root, 'bundle.tar.gz')
  execFileSync('tar', ['-czf', archive, '-C', input, ...paths, 'prbeacon-version.json'])
  const files = { 1: readFileSync(archive), 2: Buffer.from('image fixture') }
  const asset = (id) => ({ id, size: files[id].length, digest: sha256(files[id]) })
  const repository = 'example-org/prbeacon'
  const source = { repository, asset: async ({ id }) => new Response(files[id]) }
  const previousPath = process.env.PATH
  t.after(() => { process.env.PATH = previousPath })
  writeFileSync(join(root, 'docker'), '#!/bin/sh\nif [ "$1" = load ]; then printf "Loaded image: %s\\n" "' +
    imageName(stable.tag) + '"; fi\n', { mode: 0o700 })
  process.env.PATH = root + ':' + previousPath
  const candidate = { ...stable, bundle: asset(1), image: asset(2) }
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const keyFile = join(root, 'release.pub')
  writeFileSync(keyFile, publicKey.export({ type: 'spki', format: 'pem' }))
  files[3] = sign(null, releaseSignaturePayload(repository, candidate), privateKey)
  candidate.signature = asset(3)
  await assert.rejects(stageRelease(root, source, { ...candidate, signature: undefined }, keyFile), /缺少.*签名/)
  await assert.rejects(stageRelease(root, { ...source, repository: 'other/repo' }, candidate, keyFile), /签名无效/)
  await assert.rejects(stageRelease(root, source, { ...candidate, sha: oldSha }, keyFile), /签名无效/)
  await stageRelease(root, source, candidate, keyFile)
  assert.deepEqual(readJson(join(releaseDirectory(root, stable.tag), 'prbeacon-version.json')), { ...stable, publisherUpdateProtocol: 1 })
  assert.equal(activeVersion(root), null)
})

test('signed admin-only release keeps live stack pinned through rollback and later Compose calls', async t => {
  const root = temporary(t)
  const old = releaseDirectory(root, oldVersion.tag)
  const input = join(root, 'input')
  const paths = ['compose.yaml', 'compose.release.yaml', 'Caddyfile', 'Caddyfile.routes', 'Dockerfile',
    '.dockerignore', 'requirements.txt', 'preview/publish.py', 'bootstrap/bin/prbeacon.mjs',
    'bootstrap/admin-ui/dist/index.html', 'bootstrap/bin/deployment.mjs', 'prbeacon-version.json']
  for (const dir of ['preview', 'bootstrap/bin', 'bootstrap/admin-ui/dist']) mkdirSync(join(old, dir), { recursive: true })
  for (const path of paths) writeFileSync(join(old, path), 'fixture')
  writeFileSync(join(old, 'prbeacon-version.json'), JSON.stringify({ ...oldVersion, publisherUpdateProtocol: 1 }))
  writeFileSync(versionPath(root, 'installed-version'), JSON.stringify({ current: oldVersion, previous: null }))
  cpSync(old, input, { recursive: true })
  writeFileSync(join(input, 'bootstrap/admin-ui/dist/index.html'), 'new admin')
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const key = join(root, 'release.pub')
  writeFileSync(key, publicKey.export({ type: 'spki', format: 'pem' }))
  const repository = 'example-org/prbeacon'
  const requests = []
  async function stage(version) {
    const archive = join(root, 'bundle.tar.gz')
    writeFileSync(join(input, 'prbeacon-version.json'), JSON.stringify({ ...version, publisherUpdateProtocol: 1 }))
    execFileSync('tar', ['-czf', archive, '-C', input, ...paths], { env: { ...process.env, COPYFILE_DISABLE: '1' } })
    const files = { bundle: readFileSync(archive), image: Buffer.from('publisher') }
    const asset = id => ({ id, size: files[id].length, digest: sha256(files[id]) })
    const candidate = { ...version, bundle: asset('bundle'), image: asset('image') }
    files.signature = sign(null, releaseSignaturePayload(repository, candidate), privateKey)
    candidate.signature = asset('signature')
    return stageRelease(root, { repository, asset: async ({ id }) => {
      requests.push(id)
      if (id === 'image') throw new Error('full switch requested')
      return new Response(files[id])
    } }, candidate, key)
  }
  const staged = await stage(stable)
  assert.deepEqual(staged, { adminOnly: true })
  assert.deepEqual(requests, ['signature', 'bundle'])
  const options = { ...staged, stopAdmin() {}, checkStack: assert.fail, stopStackPublisher: assert.fail, restartStack: assert.fail }
  const starts = []
  await activateRelease(root, stable, async (_, version) => {
    starts.push(version.tag)
    if (version.tag === stable.tag) throw new Error('unhealthy')
  }, options)
  assert.deepEqual(starts, [stable.tag, oldVersion.tag])
  assert.deepEqual(activeVersion(root).current, oldVersion)
  assert.equal(readJson(versionPath(root, 'update-result')).phase, 'error')
  await activateRelease(root, stable, async () => {}, options)
  assert.deepEqual(activeVersion(root).current.stack, oldVersion)
  assert.equal(serviceInvocation(root, root, ['ps']).env.PREVIEW_PUBLISHER_IMAGE, imageName(oldVersion.tag))
  // A one-time supervisor migration can leave the original public stack
  // pinned while its admin already supports the new deployment options.
  writeFileSync(join(old, 'bootstrap/bin/deployment.mjs'), 'previous supervisor')
  paths.push('bootstrap/bin/auto-updates.mjs')
  writeFileSync(join(input, 'bootstrap/bin/auto-updates.mjs'), 'admin scheduler')
  assert.deepEqual(await stage(preview), { adminOnly: true })
  writeFileSync(join(input, 'bootstrap/bin/deployment.mjs'), 'changed compose arguments')
  await assert.rejects(stage(preview), /full switch requested/)
  writeFileSync(join(input, 'bootstrap/bin/deployment.mjs'), 'fixture')
  writeFileSync(join(input, 'preview/publish.py'), 'changed runtime')
  await assert.rejects(stage(preview), /full switch requested/)
  assert.equal(requests.at(-1), 'image')
})

test('activates a version only after both health checks and rolls back when the new admin fails', async (t) => {
  const root = temporary(t)
  const trace = []
  writeFileSync(versionPath(root, 'installed-version'), JSON.stringify({ current: oldVersion, previous: null }))
  const common = {
    checkStack: () => true,
    stopStackPublisher: () => {},
    restartStack: (_root, version) => trace.push('stack:' + version.tag),
    stopAdmin: () => trace.push('stop'),
  }
  const first = async (_source, version) => {
    trace.push('admin:' + version.tag)
    if (version.tag === stable.tag) throw new Error('admin fixture unhealthy')
  }
  await activateRelease(root, stable, first, common)
  assert.deepEqual(trace, ['stack:v1.2.0', 'stop', 'admin:v1.2.0', 'stop', 'stack:v1.1.0', 'admin:v1.1.0'])
  assert.equal(readJson(versionPath(root, 'update-result')).phase, 'error')
  assert.deepEqual(activeVersion(root), { current: oldVersion, previous: null })
  assert.equal(readJson(versionPath(root, 'pending-version')), null)

  await activateRelease(root, stable, async () => {}, common)
  assert.deepEqual(activeVersion(root), { current: stable, previous: oldVersion })
  assert.equal(readJson(versionPath(root, 'update-result')).phase, 'success')
})

test('failed stack activation restores the previous version and resuming clears an interrupted preparation', async (t) => {
  const root = temporary(t)
  const trace = []
  await activateRelease(root, stable, async (code, version) => {
    trace.push(['admin', version])
    assert.equal(code, root)
  }, {
    checkStack: () => true,
    stopStackPublisher() {},
    stopAdmin() {},
    restartStack: (_root, version) => {
      trace.push(['stack', version])
      if (version) throw new Error('stack fixture unhealthy')
    },
  })
  assert.deepEqual(trace, [['stack', stable], ['stack', null], ['admin', null]])
  assert.equal(activeVersion(root), null)
  const result = versionPath(root, 'update-result')
  writeFileSync(result, JSON.stringify({ phase: 'running' }))
  recoverInterruptedUpdate(root)
  assert.match(readJson(result).message, /中断/)
})

test('rolls back SQLite migration and keeps publication paused through candidate health checks', async (t) => {
  const root = temporary(t)
  const maintenance = join(root, 'state', 'rate-policy', 'update-maintenance')
  const catalog = join(root, 'state', 'public', '.preview-catalog')
  mkdirSync(catalog, { recursive: true })
  writeFileSync(join(catalog, 'metadata.sqlite'), 'old catalog snapshot')
  writeFileSync(versionPath(root, 'installed-version'), JSON.stringify({ current: oldVersion, previous: null }))

  await activateRelease(root, stable, async (_code, version) => {
    assert.match(readFileSync(maintenance, 'utf8'), /paused/)
    if (version?.tag === stable.tag) throw new Error('candidate health check failed')
  }, {
    checkStack: () => true,
    stopStackPublisher: () => assert.match(readFileSync(maintenance, 'utf8'), /paused/),
    stopAdmin() {},
    restartStack(_root, version) {
      if (version?.tag === stable.tag) writeFileSync(join(catalog, 'metadata.sqlite'), 'candidate catalog')
      else assert.equal(readFileSync(join(catalog, 'metadata.sqlite'), 'utf8'), 'old catalog snapshot')
    },
  })
  assert.equal(activeVersion(root).current.tag, oldVersion.tag)
  assert.equal(readFileSync(join(catalog, 'metadata.sqlite'), 'utf8'), 'old catalog snapshot')
  assert.throws(() => readFileSync(maintenance), { code: 'ENOENT' })
})

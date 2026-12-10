import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import {
  chmodSync, cpSync, createReadStream, createWriteStream, mkdirSync, mkdtempSync,
  readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createGzip } from 'node:zlib'

import { runDeployment } from '../../bin/deployment.mjs'
import { activeVersion, imageName, readJson, versionPath } from '../../bin/releases.mjs'

const repo = fileURLToPath(new URL('../../../', import.meta.url))
const devFixture = fileURLToPath(new URL('./github-fixture.mjs', import.meta.url))
const adminUser = 'example-admin'
const configName = 'config-E2e'
const uploadHost = 'upload.example.test'
const previewHost = 'pr-7-r123.preview.example.test'
const tunnelPreviewHost = 'pr-7.example-org-demo.example.test'
const cap = { timeout: 180_000, maxBuffer: 3 * 1024 ** 2 }
const exec = promisify(execFile)
const sha256 = (data) => createHash('sha256').update(data).digest('hex')
const codeFiles = ['compose.yaml', 'compose.release.yaml', 'Caddyfile', 'Caddyfile.routes', 'Dockerfile',
  'requirements.txt', '.dockerignore', 'preview', 'bootstrap/bin', 'bootstrap/admin-ui/dist']

async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server.address().port
}

async function freePort() {
  const server = createServer()
  const port = await listen(server)
  await promisify(server.close.bind(server))()
  return port
}

function request(send, options, fields) {
  return new Promise((resolve, reject) => {
    const body = fields ? new URLSearchParams(fields).toString() : ''
    const headers = fields ? { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) } : {}
    const req = send({ ...options, agent: false, method: fields ? 'POST' : 'GET',
      headers: { ...options.headers, ...headers }, signal: AbortSignal.timeout(3000) }, (response) => {
      const chunks = []
      response.on('data', (chunk) => chunks.push(chunk))
      response.on('error', reject)
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString()
        resolve({ status: response.statusCode, headers: response.headers, text, json: () => JSON.parse(text) })
      })
    })
    req.on('error', reject)
    req.end(body)
  })
}

async function eventually(label, check, timeout = 120_000) {
  const end = Date.now() + timeout
  let lastError
  do {
    try {
      return await check()
    } catch (error) {
      lastError = error
    }
    await delay(250)
  } while (Date.now() < end)
  throw new Error(label, { cause: lastError })
}

function prepareCode(destination, version) {
  mkdirSync(destination, { recursive: true })
  for (const file of codeFiles) {
    cpSync(join(repo, file), join(destination, file), { recursive: true })
  }
  const compose = join(destination, 'compose.yaml')
  const config = readFileSync(compose, 'utf8')
  writeFileSync(compose, config.replace(/PREVIEW_GITHUB_READ_TOKEN: .*\n/,
    "PREVIEW_GITHUB_READ_TOKEN: ''\n      PREVIEW_GITHUB_API: http://127.0.0.1:1\n"))
  writeFileSync(join(destination, 'prbeacon-version.json'), JSON.stringify({ ...version, publisherUpdateProtocol: 1 }))
}

async function asset(name, id, path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return { name, id, size: statSync(path).size, state: 'uploaded', digest: 'sha256:' + hash.digest('hex') }
}

async function makeRelease(dir, version, index, arch, candidate) {
  const bundle = candidate ? join(candidate, 'prbeacon-server.tar.gz') : join(dir, 'bundle-' + index + '.tar.gz')
  const image = candidate ? join(candidate, 'prbeacon-publisher-linux-amd64.tar.gz') : join(dir, 'publisher-' + index + '.tar.gz')
  if (!candidate) {
    const code = join(dir, 'code-' + index)
    prepareCode(code, { tag: version.tag, sha: version.sha })
    await exec('tar', ['-czf', bundle, '-C', code, ...codeFiles, 'prbeacon-version.json'], cap)
    const saving = spawn('docker', ['image', 'save', imageName(version.tag)], { stdio: ['ignore', 'pipe', 'inherit'] })
    const exited = once(saving, 'close')
    await pipeline(saving.stdout, createGzip(), createWriteStream(image))
    assert.equal((await exited)[0], 0, 'docker image save succeeded')
  }
  return {
    assets: [await asset('prbeacon-server.tar.gz', index * 10, bundle),
      await asset(`prbeacon-publisher-linux-${arch}.tar.gz`, index * 10 + 1, image)],
    paths: new Map([[index * 10, bundle], [index * 10 + 1, image]]),
    draft: false, prerelease: version.tag.startsWith('preview-'),
    tag_name: version.tag, sha: version.sha, body: version.message,
    published_at: new Date().toISOString(),
  }
}

function releaseSource(releases) {
  const calls = { preview: 0, login: 0, assets: [], downloads: [] }
  let previewTag = releases.find((entry) => entry.prerelease).tag_name
  const server = createServer((request, response) => {
    const { pathname } = new URL(request.url, 'http://127.0.0.1')
    let body
    if (pathname === '/token') {
      body = { token: 'fixture-registry-pull' }
    } else if (/^\/v2\/(?:example-org|example-fork)\/prbeacon\//.test(pathname) && request.headers.authorization === 'Bearer fixture-registry-pull') {
      if (pathname.endsWith('/manifests/preview')) {
        const preview = releases.find((entry) => entry.tag_name === previewTag)
        calls.preview++
        body = {
          schemaVersion: 2, mediaType: 'application/vnd.oci.image.manifest.v1+json',
          artifactType: 'application/vnd.prbeacon.preview.v1',
          annotations: {
            'org.opencontainers.image.revision': preview.sha,
            'org.opencontainers.image.description': preview.body,
            'org.opencontainers.image.created': preview.published_at,
          },
          layers: preview.assets.map(({ name, digest, size }) => ({ size, digest, annotations: { 'org.opencontainers.image.title': name } })),
        }
      } else if (pathname.includes('/blobs/')) {
        const release = releases.find((entry) => entry.prerelease && entry.assets.some(({ digest }) => pathname.endsWith('/' + digest)))
        if (release) {
          const { id } = release.assets.find(({ digest }) => pathname.endsWith('/' + digest))
          calls.assets.push(id)
          calls.downloads.push(pathname)
          response.writeHead(200, { 'Content-Type': 'application/octet-stream' })
          createReadStream(release.paths.get(id)).pipe(response)
          return
        }
      }
    } else if (pathname === '/login/device/code' && request.method === 'POST') {
      calls.login++
      body = { device_code: 'fixture-device', user_code: 'TEST-CODE', expires_in: 60, interval: 1 }
    } else if (pathname === '/login/oauth/access_token' && request.method === 'POST') {
      body = { access_token: 'fixture-access' }
    } else if (pathname === '/user' && request.headers.authorization === 'Bearer fixture-access') {
      body = { login: adminUser }
    } else {
      const prefix = pathname.startsWith('/repos/example-fork/') ? '/repos/example-fork/prbeacon' : '/repos/example-org/prbeacon'
      if (pathname === prefix + '/releases/latest') body = releases.find((entry) => !entry.prerelease)
      else if (pathname.startsWith(prefix + '/commits/')) {
        const found = releases.find(({ tag_name }) => tag_name === pathname.slice((prefix + '/commits/').length))
        if (found) body = { sha: found.sha, commit: { message: found.body } }
      } else if (pathname.startsWith(prefix + '/compare/')) {
        body = { status: 'ahead', ahead_by: 2, behind_by: 0 }
      } else if (pathname.startsWith(prefix + '/releases/assets/')) {
        const id = Number(pathname.split('/').at(-1))
        const found = releases.find(({ paths, prerelease }) => !prerelease && paths.has(id))
        if (found && request.headers.accept === 'application/octet-stream') {
          calls.assets.push(id)
          calls.downloads.push(pathname)
          response.writeHead(200, { 'Content-Type': 'application/octet-stream' })
          createReadStream(found.paths.get(id)).pipe(response)
          return
        }
      }
    }
    request.resume()
    response.writeHead(body ? 200 : 404, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify(body ?? { message: 'Unexpected fixture endpoint' }))
  })
  return { calls, server, selectPreview: (tag) => { previewTag = tag } }
}

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  const exited = once(child, 'exit')
  const timeout = setTimeout(() => child.kill('SIGKILL'), 10_000)
  child.kill('SIGTERM')
  try {
    await exited
  } finally {
    clearTimeout(timeout)
  }
}

test('Compose update preserves an existing HTTPS preview and GitHub session through upgrade and rollback',
  { timeout: 12 * 60_000 }, async (t) => {
    assert.equal(process.platform, 'linux', 'Run the Compose test on Linux or inside a local Linux VM')
    const arch = { x64: 'amd64', arm64: 'arm64' }[process.arch]
    assert.ok(arch)
    assert.ok(!process.env.DOCKER_HOST || process.env.DOCKER_HOST.startsWith('unix://'), 'Use a local Docker daemon')
    const context = await exec('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], cap)
    assert.match(context.stdout.trim(), /^unix:\/\//, 'Use a local Docker context')
    await exec('docker', ['compose', 'version'], cap)
    assert.ok(statSync(join(repo, 'bootstrap/admin-ui/dist/index.html')).isFile(), 'Build the management UI first')

    const dir = mkdtempSync(join(tmpdir(), 'prbeacon-e2e-'))
    const root = join(dir, 'deployment')
    const project = 'prbeacon-e2e-' + randomBytes(5).toString('hex')
    const initial = { tag: 'v0.0.0', sha: randomBytes(20).toString('hex') }
    const good = { tag: 'v0.1.' + Number.parseInt(randomBytes(3).toString('hex'), 16),
      sha: randomBytes(20).toString('hex'), message: 'A healthy formal update' }
    const previewSha = (await exec('git', ['rev-parse', 'HEAD'], { ...cap, cwd: repo })).stdout.trim()
    const next = { tag: 'preview-' + previewSha, sha: previewSha, message: 'A healthy GHCR preview' }
    const badSha = randomBytes(20).toString('hex')
    const bad = { tag: 'preview-' + badSha, sha: badSha, message: 'Health-check rollback fixture' }
    const baseImage = project + '-publisher'
    const savedProject = process.env.COMPOSE_PROJECT_NAME
    process.env.COMPOSE_PROJECT_NAME = project
    let supervisor, events, fixture, compose
    let adminLog = '', dockerEvents = ''
    let passed = false
    t.after(async () => {
      try {
        if (!passed && compose) {
          t.diagnostic(JSON.stringify(readJson(versionPath(root, 'update-result')) ?? {}))
          t.diagnostic(adminLog)
          t.diagnostic(dockerEvents)
          const logs = await compose(['logs', '--no-color', '--tail', '30']).catch((error) => ({ stdout: error.message }))
          t.diagnostic(logs.stdout)
        }
        await stop(supervisor)
        await stop(events)
        if (fixture?.server.listening) {
          fixture.server.closeAllConnections()
          await promisify(fixture.server.close.bind(fixture.server))()
        }
      } finally {
        if (compose) await compose(['down', '--remove-orphans']).catch((error) => t.diagnostic(error.message))
        await exec('docker', ['image', 'rm', baseImage, imageName(good.tag), imageName(next.tag), imageName(bad.tag)], cap).catch(() => {})
        if (savedProject === undefined) delete process.env.COMPOSE_PROJECT_NAME
        else process.env.COMPOSE_PROJECT_NAME = savedProject
        rmSync(dir, { recursive: true, force: true })
      }
    })

    const httpsPort = await freePort()
    const adminPort = await freePort()
    prepareCode(root, initial)
    const config = join(root, '.local', 'configurations', configName)
    mkdirSync(join(config, 'tls'), { recursive: true })
    writeFileSync(join(root, '.local', 'active-config'), configName)
    writeFileSync(join(config, '.env'), `PREVIEW_UPLOAD_DOMAIN=${uploadHost}\nPREVIEW_BASE_DOMAIN=preview.example.test\nPREVIEW_UID=${process.getuid()}\nPREVIEW_GID=${process.getgid()}\nPREVIEW_HTTPS_PUBLISH=127.0.0.1:${httpsPort}:8443\n`, { mode: 0o600 })
    writeFileSync(join(config, 'owners.json'), JSON.stringify([{ login: 'example-org', owner_id: 42 }]))
    const cert = join(config, 'tls/fullchain.pem')
    const key = join(config, 'tls/privkey.pem')
    await exec('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1',
      '-subj', '/CN=' + uploadHost, '-addext', `subjectAltName=DNS:${uploadHost},DNS:*.preview.example.test`,
      '-keyout', key, '-out', cert], cap)
    chmodSync(key, 0o600)
    const projectFiles = ['.env', 'owners.json', 'tls/fullchain.pem', 'tls/privkey.pem']
    const configDigests = () => projectFiles.map((file) => sha256(readFileSync(join(config, file))))
    const originalConfig = configDigests()
    compose = (args) => exec('docker', ['compose', '-f', join(root, 'compose.yaml'), '--env-file', join(config, '.env'), ...args],
      { ...cap, env: { ...process.env, PREVIEW_CODE_DIR: root, PREVIEW_CONFIG_DIR: config } })
    const imageId = async (name) => (await exec('docker', ['image', 'inspect', '--format', '{{.Id}}', name], cap)).stdout.trim()
    const publisher = async () => {
      const id = (await compose(['ps', '-q', 'publisher'])).stdout.trim()
      assert.ok(id)
      return { id, image: (await exec('docker', ['inspect', '--format', '{{.Image}}', id], cap)).stdout.trim() }
    }

    await exec('docker', ['build', '--tag', baseImage, root], cap)
    const imageContext = join(dir, 'image')
    mkdirSync(imageContext)
    const imageFile = join(imageContext, 'Dockerfile')
    writeFileSync(imageFile, `FROM ${baseImage}\nLABEL org.prbeacon.e2e.version="${good.tag}"\n`)
    await exec('docker', ['build', '-t', imageName(good.tag), imageContext], cap)
    const candidate = join(dir, 'candidate')
    mkdirSync(candidate)
    await exec('bash', ['scripts/build-version-assets.sh', next.tag, candidate], {
      ...cap, cwd: repo, env: { ...process.env, GITHUB_SHA: next.sha, PR_PREVIEW_ADMIN_CLIENT_ID: '' },
    })
    const candidateImage = await imageId(imageName(next.tag))
    const failingPublisher = "import sqlite3,time; db=sqlite3.connect('/srv/preview/published/.preview-catalog/metadata.sqlite'); db.execute('DELETE FROM preview_records'); db.commit(); db.close(); time.sleep(600)"
    writeFileSync(imageFile, `FROM ${imageName(next.tag)}\nENTRYPOINT ${JSON.stringify(['python3', '-c', failingPublisher])}\n`)
    await exec('docker', ['build', '-t', imageName(bad.tag), imageContext], cap)
    const goodImage = await imageId(imageName(good.tag))
    assert.notEqual(goodImage, await imageId(baseImage))
    const releases = [await makeRelease(dir, good, 1, arch), await makeRelease(dir, next, 2, arch, candidate),
      await makeRelease(dir, bad, 3, arch)]
    // Force the updater to load each image from its downloaded asset.
    await exec('docker', ['image', 'rm', imageName(bad.tag), imageName(next.tag), imageName(good.tag)], cap)

    // A previous successful deployment, with a public HTML page and a static asset.
    const published = join(root, 'state', 'public', '123', '7')
    const originalRelease = `${initial.sha}-1-1-${'b'.repeat(64)}`
    mkdirSync(join(published, originalRelease), { recursive: true })
    const html = '<!doctype html><title>Existing PR preview</title><script src="/app.js"></script>'
    const javascript = 'console.log("original preview asset")'
    writeFileSync(join(published, originalRelease, 'index.html'), html)
    writeFileSync(join(published, originalRelease, 'app.js'), javascript)
    writeFileSync(join(published, '.preview.json'), JSON.stringify({
      release: originalRelease, repository: 'example-org/demo', deployedAt: new Date().toISOString(),
    }))
    symlinkSync(originalRelease, join(published, 'current'))
    const hostBindings = join(root, 'state', 'public', '.hosts')
    mkdirSync(hostBindings, { recursive: true })
    symlinkSync('../123/7', join(hostBindings, tunnelPreviewHost))
    runDeployment(root, 'restart')
    const originalPublisher = await publisher()
    const ca = readFileSync(cert)
    async function assertPreview() {
      for (const [path, contents] of [['/', html], ['/app.js', javascript]]) {
        const response = await request(httpsRequest, { hostname: '127.0.0.1', port: httpsPort, path, ca,
          servername: previewHost, headers: { Host: previewHost } })
        assert.equal(response.status, 200)
        assert.equal(response.text, contents)
        const tunnelOrigin = await request(httpsRequest, { hostname: '127.0.0.1', port: httpsPort, path, ca,
          servername: uploadHost, headers: { Host: tunnelPreviewHost } })
        assert.equal(tunnelOrigin.status, 200, 'the tunnel uses the upload certificate and preserves the preview host')
        assert.equal(tunnelOrigin.text, contents)
      }
      assert.deepEqual(configDigests(), originalConfig)
      const upload = await request(httpsRequest, { hostname: '127.0.0.1', port: httpsPort, path: '/', ca,
        servername: uploadHost, headers: { Host: uploadHost } })
      assert.equal(upload.status, 404, 'upload host still serves its own HTTPS route')
    }
    await assertPreview()

    fixture = releaseSource(releases)
    const fixturePort = await listen(fixture.server)
    events = spawn('docker', ['events', '--filter', 'type=container', '--filter',
      'label=com.docker.compose.project=' + project, '--format', '{{json .}}'], { stdio: ['ignore', 'pipe', 'inherit'] })
    events.stdout.on('data', (chunk) => { dockerEvents += chunk })
    supervisor = spawn(process.execPath, ['--import', devFixture, join(root, 'bootstrap/bin/admin-service.mjs'),
      '--dir', root, '--port', String(adminPort)], {
      env: { ...process.env, FIXTURE_GITHUB_ORIGIN: `http://127.0.0.1:${fixturePort}`,
        PRBEACON_RELEASE_REPOSITORY: 'example-org/prbeacon', PRBEACON_RELEASE_TOKEN: '',
        PR_PREVIEW_ADMIN_USER: adminUser, PR_PREVIEW_ADMIN_CLIENT_ID: 'fixture-client-id' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    for (const stream of [supervisor.stdout, supervisor.stderr]) stream.on('data', (chunk) => { adminLog += chunk })

    let cookie
    const api = (path, fields, authorization = cookie) => request(httpRequest, {
      hostname: '127.0.0.1', port: adminPort, path,
      headers: { Origin: `http://127.0.0.1:${adminPort}`, ...(authorization ? { Cookie: authorization } : {}) },
    }, fields)
    const cookieFrom = (response, prefix) => response.headers['set-cookie'].find((value) => value.startsWith(prefix)).split(';')[0]
    await eventually('original management process started', async () => {
      assert.equal((await api('/healthz')).json().sha, initial.sha)
    }, 15_000)
    assert.equal((await api('/api/updates')).status, 401)
    const login = await api('/login', {})
    assert.equal(login.status, 200)
    assert.equal(login.json().flow.userCode, 'TEST-CODE')
    const deviceCookie = cookieFrom(login, 'pr_preview_device_')
    await eventually('OAuth flow establishes a new session', async () => {
      const response = await api('/complete-login', {}, deviceCookie)
      assert.equal(response.status, 200)
      cookie = cookieFrom(response, 'pr_preview_admin_')
    }, 8000)
    const sessionFile = join(root, '.local', `admin-session-${adminPort}.json`)
    const savedSession = sha256(readFileSync(sessionFile))
    const assertCatalog = async () => {
      const response = await api('/api/preview-records?repository=123')
      assert.equal(response.status, 200)
      assert.equal(response.json().records[0]?.record.release, originalRelease)
      assert.equal(response.json().records[0]?.record.repository, 'example-org/demo')
    }
    await assertCatalog()

    const original = (await api('/api/updates')).json().stable.candidate
    const override = 'example-fork/prbeacon'
    assert.equal((await api('/api/updates/source', { repository: override })).json().repository, override)
    assert.equal((await api('/api/updates/install', { channel: 'stable', selection: original.selection })).status, 409)
    const checked = (await api('/api/updates')).json()
    assert.equal(checked.repository, override)
    const stable = checked.stable.candidate
    assert.notEqual(stable.selection, original.selection)
    assert.equal(stable.comparison, 'ahead')
    assert.equal(stable.sha, good.sha)
    assert.equal(stable.message, good.message)
    assert.equal(fixture.calls.preview, 0)
    assert.equal((await api('/api/updates/install', { channel: 'stable', selection: 'stale' })).status, 409)
    assert.equal((await api('/api/updates/install', { channel: 'stable', selection: stable.selection })).status, 202)
    await eventually('stable installs and its management process passes health checks', async () => {
      const response = (await api('/api/updates')).json()
      assert.equal(response.current.sha, good.sha)
      assert.equal(response.repository, override)
      assert.equal(response.status.phase, 'success')
    })
    assert.ok(fixture.calls.downloads.some((url) => url.startsWith('/repos/example-fork/prbeacon/releases/assets/')))
    const updatedPublisher = await publisher()
    assert.notEqual(updatedPublisher.id, originalPublisher.id)
    assert.equal(updatedPublisher.image, goodImage)
    await assertPreview()
    assert.equal((await api('/api/session')).json().user, adminUser)
    assert.equal(sha256(readFileSync(sessionFile)), savedSession)
    await assertCatalog()

    const pinned = (await api('/api/updates/check-preview', {})).json().candidate
    assert.equal(fixture.calls.preview, 1)
    assert.equal(pinned.sha, next.sha)
    assert.equal(pinned.message, next.message)
    fixture.selectPreview(bad.tag)
    assert.equal((await api('/api/updates/install', { channel: 'preview', selection: pinned.selection })).status, 202)
    await eventually('the pinned GHCR preview installs after the alias moves', async () => {
      const response = (await api('/api/updates')).json()
      assert.equal(response.current.sha, next.sha)
      assert.equal(response.status.phase, 'success')
    })
    assert.ok(fixture.calls.downloads.some((url) => url.startsWith('/v2/example-fork/prbeacon/blobs/')))
    const previewPublisher = await publisher()
    assert.notEqual(previewPublisher.id, updatedPublisher.id)
    assert.equal(previewPublisher.image, candidateImage)
    await assertPreview()
    assert.equal((await api('/api/session')).json().user, adminUser)

    const manual = (await api('/api/updates/check-preview', {})).json().candidate
    assert.equal(fixture.calls.preview, 2)
    assert.equal(manual.sha, bad.sha)
    assert.equal(manual.message, bad.message)
    assert.equal(manual.aheadBy, 2)
    assert.equal((await api('/api/updates/install', { channel: 'preview', selection: manual.selection })).status, 202)
    await eventually('unhealthy publisher causes automatic rollback', async () => {
      const response = (await api('/api/updates')).json()
      assert.equal(response.current.sha, next.sha)
      assert.equal(response.status.phase, 'error')
      assert.match(response.status.message, /已恢复上一版/)
    })
    assert.ok(dockerEvents.split('\n').some((line) => {
      if (!line.includes('health_status: unhealthy')) return false
      return JSON.parse(line).Actor.Attributes['com.docker.compose.service'] === 'caddy'
    }), 'real Caddy health check detected the failed publisher')
    const restoredPublisher = await publisher()
    assert.notEqual(restoredPublisher.id, previewPublisher.id)
    assert.equal(restoredPublisher.image, candidateImage)
    assert.deepEqual(activeVersion(root).current, { tag: next.tag, sha: next.sha })
    assert.equal(readJson(versionPath(root, 'pending-version')), null)
    await assertPreview()
    assert.equal((await api('/api/session')).json().user, adminUser)
    assert.equal((await api('/api/updates', undefined, '')).status, 401)
    assert.equal(fixture.calls.login, 1)
    assert.equal(sha256(readFileSync(sessionFile)), savedSession)
    await assertCatalog()
    assert.deepEqual(fixture.calls.assets, [10, 11, 20, 21, 30, 31])
    passed = true
  })

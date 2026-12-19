import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { once } from 'node:events'
import {
  chmodSync, cpSync, createReadStream, createWriteStream, mkdirSync, mkdtempSync,
  readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createGzip } from 'node:zlib'

import { activeConfig, runDeployment } from '../../bin/deployment.mjs'
import { activeVersion, imageName, readJson, versionPath } from '../../bin/releases.mjs'

import { releaseSignaturePayload } from '../../bin/update-install.mjs'

const repo = fileURLToPath(new URL('../../../', import.meta.url))
const devFixture = fileURLToPath(new URL('./github-fixture.mjs', import.meta.url))
const adminUser = 'owner@example.test'
const accessHost = 'login.example.test'
const accessTeam = 'example.cloudflareaccess.com'
const accessAudience = 'a'.repeat(64)
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const accessKey = { ...publicKey.export({ format: 'jwk' }), kid: 'compose-test', alg: 'RS256' }

function accessAssertion() {
  const header = { alg: 'RS256', kid: accessKey.kid }
  const claims = {
    iss: 'https://' + accessTeam, aud: [accessAudience], email: adminUser,
    type: 'app', sub: 'compose-owner', exp: Math.floor(Date.now() / 1000) + 900,
  }
  const signed = [header, claims].map((part) => Buffer.from(JSON.stringify(part)).toString('base64url')).join('.')
  return signed + '.' + sign('RSA-SHA256', Buffer.from(signed), privateKey).toString('base64url')
}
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

async function makeRelease(dir, version, index, arch, signingKey, repository, candidate) {
  const bundle = candidate ? join(candidate, 'prbeacon-server.tar.gz') : join(dir, 'bundle-' + index + '.tar.gz')
  const image = candidate ? join(candidate, 'prbeacon-publisher-linux-amd64.tar.gz') : join(dir, 'publisher-' + index + '.tar.gz')
  if (!candidate) {
    const code = join(dir, 'code-' + index)
    prepareCode(code, { tag: version.tag, sha: version.sha })
    if (index === 1) {
      const caddy = join(code, 'Caddyfile')
      writeFileSync(caddy, readFileSync(caddy, 'utf8').replace(/^.*header X-Prbeacon-Client-IP.*\n/m, ''))
    }
    await exec('tar', ['-czf', bundle, '-C', code, ...codeFiles, 'prbeacon-version.json'], cap)
    const saving = spawn('docker', ['image', 'save', imageName(version.tag)], { stdio: ['ignore', 'pipe', 'inherit'] })
    const exited = once(saving, 'close')
    await pipeline(saving.stdout, createGzip(), createWriteStream(image))
    assert.equal((await exited)[0], 0, 'docker image save succeeded')
  }
  const bundleAsset = await asset('prbeacon-server.tar.gz', index * 10, bundle)
  const imageAsset = await asset(`prbeacon-publisher-linux-${arch}.tar.gz`, index * 10 + 1, image)
  const descriptor = ({ size, digest }) => ({ size, digest: digest.slice(7) })
  const signature = join(dir, 'signature-' + index)
  writeFileSync(signature, sign(null, releaseSignaturePayload(repository, {
    ...version, bundle: descriptor(bundleAsset), image: descriptor(imageAsset),
  }), signingKey))
  return {
    assets: [bundleAsset, imageAsset, await asset('prbeacon-release.sig', index * 10 + 2, signature)],
    paths: new Map([[index * 10, bundle], [index * 10 + 1, image], [index * 10 + 2, signature]]),
    draft: false, prerelease: version.tag.startsWith('preview-'),
    tag_name: version.tag, sha: version.sha, body: version.message,
    published_at: new Date().toISOString(),
  }
}

function releaseSource(releases, registryToken) {
  const calls = { preview: 0, keys: 0, assets: [], downloads: [] }
  let previewTag = releases.find((entry) => entry.prerelease).tag_name
  const server = createServer((request, response) => {
    const { pathname } = new URL(request.url, 'http://127.0.0.1')
    let body
    if (pathname === '/token') {
      const scope = new URL(request.url, 'http://127.0.0.1').searchParams.get('scope')
      if (scope !== 'repository:example-org/prbeacon:pull' ||
          request.headers.authorization !== 'Basic ' + Buffer.from('fixture-reader:' + registryToken).toString('base64')) {
        response.writeHead(403).end()
        return
      }
      body = { token: 'fixture-registry-pull' }
    } else if (pathname.startsWith('/v2/example-org/prbeacon/') && request.headers.authorization === 'Bearer fixture-registry-pull') {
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
    } else if (pathname === '/cdn-cgi/access/certs') {
      calls.keys++
      body = { keys: [accessKey] }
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

test('Compose update preserves an existing HTTPS preview and Cloudflare Access session through upgrade and rollback',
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
    let callbackPort = await freePort()
    while (callbackPort === adminPort || callbackPort === httpsPort) callbackPort = await freePort()
    prepareCode(root, initial)
    const config = join(root, '.local', 'configurations', configName)
    mkdirSync(join(config, 'tls'), { recursive: true })
    writeFileSync(join(root, '.local', 'active-config'), configName)
    writeFileSync(join(config, '.env'), `PREVIEW_UPLOAD_DOMAIN=${uploadHost}\nPREVIEW_BASE_DOMAIN=preview.example.test\nPREVIEW_UID=${process.getuid()}\nPREVIEW_GID=${process.getgid()}\nPREVIEW_HTTPS_PUBLISH=127.0.0.1:${httpsPort}:8443\n`, { mode: 0o600 })
    writeFileSync(join(config, 'repositories.json'), JSON.stringify([{ name: 'example-org/example-repo', repository_id: 123, owner_id: 42 }]))
    const cert = join(config, 'tls/fullchain.pem')
    const key = join(config, 'tls/privkey.pem')
    await exec('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1',
      '-subj', '/CN=' + uploadHost, '-addext', `subjectAltName=DNS:${uploadHost},DNS:*.preview.example.test,DNS:*.manual.example.test`,
      '-keyout', key, '-out', cert], cap)
    chmodSync(key, 0o600)
    const projectFiles = ['.env', 'repositories.json', 'tls/fullchain.pem', 'tls/privkey.pem']
    const configDigests = () => projectFiles.map((file) => sha256(readFileSync(join(activeConfig(root) || config, file))))
    let originalConfig = configDigests()
    compose = (args) => exec('docker', ['compose', '-f', join(root, 'compose.yaml'), '--env-file', join(activeConfig(root) || config, '.env'), ...args],
      { ...cap, env: { ...process.env, PREVIEW_CODE_DIR: root, PREVIEW_CONFIG_DIR: activeConfig(root) || config } })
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
      ...cap, cwd: repo, env: { ...process.env, GITHUB_SHA: next.sha },
    })
    const candidateImage = await imageId(imageName(next.tag))
    const failingPublisher = "import sqlite3,time; db=sqlite3.connect('/srv/preview/published/.preview-catalog/metadata.sqlite'); db.execute('DELETE FROM preview_records'); db.commit(); db.close(); time.sleep(600)"
    writeFileSync(imageFile, `FROM ${imageName(next.tag)}\nENTRYPOINT ${JSON.stringify(['python3', '-c', failingPublisher])}\n`)
    await exec('docker', ['build', '-t', imageName(bad.tag), imageContext], cap)
    const goodImage = await imageId(imageName(good.tag))
    assert.notEqual(goodImage, await imageId(baseImage))
    const signing = generateKeyPairSync('ed25519')
    const keyFile = join(dir, 'release.pub')
    writeFileSync(keyFile, signing.publicKey.export({ type: 'spki', format: 'pem' }))
    const releases = [
      await makeRelease(dir, good, 1, arch, signing.privateKey, 'example-fork/prbeacon'),
      await makeRelease(dir, next, 2, arch, signing.privateKey, 'example-org/prbeacon', candidate),
      await makeRelease(dir, bad, 3, arch, signing.privateKey, 'example-org/prbeacon'),
    ]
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
    const manualRegistry = join(root, '.local/repository-domains/example.test')
    mkdirSync(manualRegistry, { recursive: true })
    writeFileSync(join(manualRegistry, 'manual-manual'), 'manual')
    const repositoryTls = join(root, 'state/repository-tls')
    mkdirSync(repositoryTls, { recursive: true, mode: 0o700 })
    writeFileSync(join(repositoryTls, 'manual.pem'), Buffer.concat([readFileSync(cert), readFileSync(key)]), { mode: 0o600 })
    runDeployment(root, 'restart')
    if (process.env.PRBEACON_ROOTLESS === '1') {
      const security = JSON.parse((await exec('docker', ['info', '--format', '{{json .SecurityOptions}}'], cap)).stdout)
      assert.ok(security.includes('name=rootless'))
      assert.notEqual(process.getuid(), 0)
      await assert.rejects(exec('docker', ['--host', 'unix:///run/docker.sock', 'info'], cap))
      for (const service of ['publisher', 'dufs', 'caddy']) {
        const { stdout } = await compose(['ps', '-q', service])
        const [container] = JSON.parse((await exec('docker', ['inspect', stdout.trim()], cap)).stdout)
        const host = container.HostConfig
        assert.equal(host.Privileged, false)
        assert.equal(host.ReadonlyRootfs, true)
        assert.deepEqual(host.CapDrop, ['ALL'])
        assert.ok(host.SecurityOpt.includes('no-new-privileges:true'))
        assert.notEqual(host.NetworkMode, 'host')
        assert.notEqual(host.PidMode, 'host')
        assert.ok(container.Mounts.every(({ Destination }) => !Destination.endsWith('docker.sock')))
      }
      await compose(['exec', '-T', 'publisher', 'sh', '-ec',
        'test ! -e /run/docker.sock; test ! -e /run/tls/privkey.pem; test ! -e /root/.ssh; ' +
        'test ! -S /run/domain-provisioning/provision.sock; touch /srv/preview/incoming/.ownership-test'])
      assert.equal(statSync(join(root, 'state', 'public-incoming', '.ownership-test')).uid, process.getuid())
      rmSync(join(root, 'state', 'public-incoming', '.ownership-test'))
      const probe = join(root, 'state', 'public-incoming', '.static-probe')
      mkdirSync(probe)
      await compose(['exec', '-T', 'publisher', 'python3', '-c', [
        'from pathlib import Path',
        'from zipfile import ZipFile',
        'from preview.publish import extract',
        'root = Path("/srv/preview/incoming/.static-probe")',
        'with ZipFile(root / "probe.zip", "w") as bundle:',
        '    bundle.writestr("index.html", "<h1>static</h1>")',
        '    bundle.writestr("script.sh", "touch /srv/preview/incoming/.static-probe/ran")',
        '(root / "out").mkdir()',
        'extract(root / "probe.zip", root / "out")',
        'assert (root / "out/script.sh").is_file()',
        'assert not (root / "ran").exists()',
      ].join('\n')])
      assert.equal(statSync(join(probe, 'out', 'script.sh')).uid, process.getuid())
      rmSync(probe, { recursive: true })
    }
    let originalPublisher = await publisher()
    let ca = readFileSync(cert)
    async function assertPreview() {
      for (const [path, contents] of [['/', html], ['/app.js', javascript]]) {
        const response = await request(httpsRequest, { hostname: '127.0.0.1', port: httpsPort, path, ca,
          servername: previewHost, headers: { Host: previewHost, Accept: 'text/html' } })
        assert.equal(response.status, 200)
        assert.equal(response.text, contents)
        const tunnelOrigin = await request(httpsRequest, { hostname: '127.0.0.1', port: httpsPort, path, ca,
          servername: uploadHost, headers: { Host: tunnelPreviewHost, Accept: 'text/html' } })
        assert.equal(tunnelOrigin.status, 200, 'the tunnel uses the upload certificate and preserves the preview host')
        assert.equal(tunnelOrigin.text, contents)
      }
      assert.deepEqual(configDigests(), originalConfig)
      const upload = await request(httpsRequest, { hostname: '127.0.0.1', port: httpsPort, path: '/', ca,
        servername: uploadHost, headers: { Host: uploadHost } })
      assert.equal(upload.status, 404, 'upload host still serves its own HTTPS route')
    }
    await assertPreview()

    // Discover and pin the actual immediate proxy address seen by Caddy in this
    // Rootless network; never trust the whole Docker subnet or arbitrary headers.
    const visitLog = join(root, 'state', 'visits', 'preview-visits.json')
    const proxyPeer = await eventually('Caddy records its immediate proxy peer', async () => {
      const entries = readFileSync(visitLog, 'utf8').trim().split('\n').map(JSON.parse)
      assert.ok(entries.some(({ proxy_peer }) => proxy_peer))
      return entries.find(({ proxy_peer }) => proxy_peer).proxy_peer
    }, 5000)
    writeFileSync(join(config, '.env'), readFileSync(join(config, '.env'), 'utf8') +
      `PREVIEW_CADDY_TRUSTED_PROXIES="trusted_proxies static ${proxyPeer}"\n`, { mode: 0o600 })
    runDeployment(root, 'restart')
    originalConfig = configDigests()
    const policy = join(root, 'state', 'rate-policy', 'limits.json')
    writeFileSync(policy, JSON.stringify({ previewPerIpDay: 3, previewPerPrHour: 0, uploadsPerOwnerDay: 100 }))
    const visit = (path, ip, headers = {}) => request(httpsRequest, {
      hostname: '127.0.0.1', port: httpsPort, path, ca, servername: uploadHost,
      headers: { Host: tunnelPreviewHost, 'CF-Connecting-IP': ip, ...headers },
    })
    for (let i = 0; i < 3; i++) assert.equal((await visit('/', '203.0.113.9')).status, 200)
    assert.equal((await visit('/', '203.0.113.9')).status, 429)
    assert.equal((await visit('/', '203.0.113.10')).status, 200)
    assert.equal((await visit('/', '203.0.113.9', { 'X-Forwarded-For': '203.0.113.11',
      'X-Real-IP': '203.0.113.12', 'X-Preview-Client': '203.0.113.13' })).status, 429)
    assert.equal((await visit('/app.js', '203.0.113.9')).status, 200)
    writeFileSync(policy, JSON.stringify({ previewPerIpDay: 100, previewPerPrHour: 0, uploadsPerOwnerDay: 100 }))

    // A syntactically valid but wrong proxy IP must fail the actual origin
    // health probe and restore the previous healthy snapshot.
    const savedTunnel = process.env.PRBEACON_PREVIEW_TUNNEL_ID
    process.env.PRBEACON_PREVIEW_TUNNEL_ID = 'fixture-tunnel'
    try {
      for (const file of projectFiles) {
        mkdirSync(dirname(join(root, file)), { recursive: true })
        cpSync(join(config, file), join(root, file))
      }
      const draftEnv = readFileSync(join(root, '.env'), 'utf8')
        .replace(/PREVIEW_CADDY_TRUSTED_PROXIES=.*\n/, 'PREVIEW_CADDY_TRUSTED_PROXIES="trusted_proxies static 192.0.2.254"\n')
      writeFileSync(join(root, '.env'), draftEnv, { mode: 0o600 })
      assert.throws(() => runDeployment(root, 'apply'), /已恢复上一份健康配置/)
      assert.equal(activeConfig(root), config)
      assert.deepEqual(configDigests(), originalConfig)
    } finally {
      if (savedTunnel === undefined) delete process.env.PRBEACON_PREVIEW_TUNNEL_ID
      else process.env.PRBEACON_PREVIEW_TUNNEL_ID = savedTunnel
    }
    await assertPreview()

    // Certbot imports go through the same lock, snapshot and health transaction.
    // A new leaf must actually be served, not merely copied onto disk.
    const renewed = join(dir, 'renewed.pem')
    const renewedKey = join(dir, 'renewed.key')
    await exec('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '2',
      '-subj', '/CN=' + uploadHost, '-addext', `subjectAltName=DNS:${uploadHost},DNS:*.preview.example.test,DNS:*.manual.example.test`,
      '-keyout', renewedKey, '-out', renewed], cap)
    const renewedChain = readFileSync(renewed, 'utf8')
    const renewedPrivateKey = readFileSync(renewedKey, 'utf8')
    const oldActiveConfig = activeConfig(root)
    assert.throws(() => runDeployment(root, 'sync-certificate', JSON.stringify({
      chain: renewedChain, key: readFileSync(key, 'utf8'),
    })), /do not match/)
    assert.equal(activeConfig(root), oldActiveConfig)
    assert.deepEqual(configDigests(), originalConfig)
    assert.match(runDeployment(root, 'sync-certificate', JSON.stringify({
      chain: renewedChain, key: renewedPrivateKey,
    })), /证书已更新/)
    assert.notEqual(activeConfig(root), oldActiveConfig)
    ca = Buffer.from(renewedChain)
    writeFileSync(join(repositoryTls, 'manual.pem'), renewedChain + renewedPrivateKey)
    runDeployment(root, 'restart')
    originalConfig = configDigests()
    assert.equal(originalConfig[0], sha256(readFileSync(join(config, '.env'))))
    assert.equal(originalConfig[1], sha256(readFileSync(join(config, 'repositories.json'))))
    assert.match(runDeployment(root, 'sync-certificate', JSON.stringify({
      chain: renewedChain, key: renewedPrivateKey,
    })), /未变化/)
    await assertPreview()

    originalPublisher = await publisher()

    const registryToken = 'ghp_fixture_update'
    fixture = releaseSource(releases, registryToken)
    const fixturePort = await listen(fixture.server)
    events = spawn('docker', ['events', '--filter', 'type=container', '--filter',
      'label=com.docker.compose.project=' + project, '--format', '{{json .}}'], { stdio: ['ignore', 'pipe', 'inherit'] })
    events.stdout.on('data', (chunk) => { dockerEvents += chunk })
    supervisor = spawn(process.execPath, ['--import', devFixture, join(root, 'bootstrap/bin/admin-service.mjs'),
      '--dir', root, '--port', String(adminPort)], {
      env: { ...process.env, FIXTURE_GITHUB_ORIGIN: `http://127.0.0.1:${fixturePort}`,
        PRBEACON_RELEASE_REPOSITORY: 'example-org/prbeacon', PRBEACON_RELEASE_TOKEN: '',
        PRBEACON_UPDATE_PUBLIC_KEY_FILE: keyFile,
        PRBEACON_PREVIEW_TUNNEL_ID: '00000000-0000-4000-8000-000000000001',
        PRBEACON_GHCR_USERNAME: '', PRBEACON_GHCR_TOKEN_FILE: '',
        PRBEACON_ACCESS_LOGIN_HOST: accessHost, PRBEACON_ACCESS_LOGIN_TEAM: accessTeam,
        PRBEACON_ACCESS_LOGIN_AUD: accessAudience, PRBEACON_ACCESS_LOGIN_EMAIL: adminUser,
        PRBEACON_ACCESS_LOGIN_PORT: String(callbackPort) },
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
    const destination = new URL(login.json().url)
    assert.equal(destination.origin, 'https://' + accessHost)
    const callback = await request(httpRequest, {
      hostname: '127.0.0.1', port: callbackPort, path: destination.pathname + destination.search,
      headers: { Host: accessHost, 'CF-Access-Jwt-Assertion': accessAssertion() },
    })
    assert.equal(callback.status, 303)
    const proof = new URL(callback.headers.location).hash.slice('#access='.length)
    const flow = cookieFrom(login, 'prbeacon_access_flow_')
    const completed = await api('/api/access/complete', { proof }, flow)
    assert.equal(completed.status, 200)
    cookie = cookieFrom(completed, 'prbeacon_access_session_')
    const sessionFile = join(root, '.local', `admin-ssh-access-session-${adminPort}.json`)
    const savedSession = sha256(readFileSync(sessionFile))
    const manualHost = 'compose.manual.example.test'
    const manualArchive = join(dir, 'manual.zip')
    const uploadManual = async (version, parameters) => {
      await exec('python3', ['-c',
        'import sys,zipfile; z=zipfile.ZipFile(sys.argv[1], "w"); ' +
        'z.writestr("index.html", sys.argv[2]); z.writestr("app.js", "console.log(1)"); z.close()',
        manualArchive, version], cap)
      return fetch(`http://127.0.0.1:${adminPort}/api/manual-sites/deploy?` + new URLSearchParams({
        slug: 'manual.compose', ...parameters,
      }), { method: 'POST', headers: { Origin: `http://127.0.0.1:${adminPort}`, Cookie: cookie,
        'Content-Type': 'application/zip' }, body: readFileSync(manualArchive), signal: AbortSignal.timeout(15_000) })
    }
    const createdManual = await uploadManual('manual version one', { create: '1' })
    assert.equal(createdManual.status, 200)
    const manualSite = await createdManual.json()
    assert.equal(manualSite.actor, adminUser)
    assert.equal(manualSite.source, 'admin-manual')
    assert.equal((await uploadManual('duplicate', { create: '1' })).status, 400)
    const changedManual = await uploadManual('manual version two', { expected: manualSite.release })
    assert.equal(changedManual.status, 200)
    assert.equal((await changedManual.json()).url, manualSite.url)
    const assertManual = async () => {
      const page = await request(httpsRequest, { hostname: '127.0.0.1', port: httpsPort, path: '/', ca,
        servername: manualHost, headers: { Host: manualHost } })
      assert.equal(page.status, 200)
      assert.equal(page.text, 'manual version two')
      const sites = await api('/api/manual-sites')
      assert.equal(sites.status, 200)
      assert.ok(JSON.stringify(sites.json()).includes(manualSite.url))
    }
    await assertManual()
    const assertCatalog = async () => {
      await assertManual()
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
    assert.equal(checked.ghcrCredentialsConfigured, false)
    const stable = checked.stable.candidate
    assert.notEqual(stable.selection, original.selection)
    assert.equal(stable.comparison, 'ahead')
    assert.equal(stable.sha, good.sha)
    assert.equal(stable.message, good.message)
    assert.equal(fixture.calls.preview, 0)
    assert.equal((await api('/api/updates/install', { channel: 'stable', selection: 'stale' })).status, 409)
    const signatureFile = releases[0].paths.get(12)
    const originalSignature = readFileSync(signatureFile)
    writeFileSync(signatureFile, Buffer.alloc(originalSignature.length))
    assert.equal((await api('/api/updates/install', { channel: 'stable', selection: stable.selection })).status, 202)
    await eventually('tampered signature is rejected before restarting the stack', async () => {
      const response = (await api('/api/updates')).json()
      assert.equal(response.status.phase, 'error')
      assert.equal(response.current.sha, initial.sha)
      assert.match(response.status.message, /校验不一致/)
    })
    writeFileSync(signatureFile, originalSignature)
    assert.deepEqual(await publisher(), originalPublisher)
    await assertPreview()
    assert.equal((await api('/api/session')).json().user, adminUser)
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

    assert.equal((await api('/api/updates/source', { repository: '' })).status, 200)
    assert.equal((await api('/api/updates')).json().ghcrCredentialsConfigured, false)
    assert.equal((await api('/api/updates/check-preview', {})).status, 502)
    const savedGhcr = await api('/api/updates/ghcr-credentials', {
      repository: 'example-org/prbeacon', username: 'fixture-reader', token: registryToken,
    })
    assert.deepEqual(savedGhcr.json(), { ghcrCredentialsConfigured: true })
    const privateSource = (await api('/api/updates')).json()
    assert.equal(privateSource.ghcrCredentialsConfigured, true)
    assert.ok(!JSON.stringify(privateSource).includes(registryToken))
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
    assert.ok(fixture.calls.downloads.some((url) => url.startsWith('/v2/example-org/prbeacon/blobs/')))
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
    assert.equal(fixture.calls.keys, 1)
    assert.equal(sha256(readFileSync(sessionFile)), savedSession)
    await assertCatalog()
    assert.deepEqual(fixture.calls.assets, [12, 12, 10, 11, 22, 20, 21, 32, 30, 31])

    // Restarting or rolling back the server must not reset a visitor's quota.
    writeFileSync(policy, JSON.stringify({ previewPerIpDay: 3, previewPerPrHour: 0, uploadsPerOwnerDay: 100 }))
    assert.equal((await visit('/', '203.0.113.9')).status, 429)
    assert.equal((await visit('/', '203.0.113.10')).status, 200)
    assert.equal((await visit('/app.js', '203.0.113.9')).status, 200)
    writeFileSync(policy, JSON.stringify({ previewPerIpDay: 100, previewPerPrHour: 0, uploadsPerOwnerDay: 100 }))

    const projects = await api('/api/projects')
    assert.equal(projects.status, 200)
    assert.ok(projects.json().some(({ repositoryId }) => repositoryId === '123'))
    const preview = { repositoryId: '123', pr: '7', release: originalRelease }
    assert.equal((await api('/api/manage-preview', { ...preview, operation: 'delete' }, '')).status, 401)
    for (const operation of ['unpublish', 'delete']) {
      assert.equal((await api('/api/manage-preview', { ...preview, operation })).status, 202)
      await eventually('preview ' + operation + ' completed', async () => {
        const state = (await api('/api/config')).json()
        assert.equal(state.busy, false)
        assert.ok(state.result && !state.result.failed, state.result?.message)
      })
      const audit = await api('/api/audit?action=preview-' + operation + '&outcome=success')
      assert.equal(audit.json().events[0]?.actor, adminUser)
    }
    const history = await api('/api/previews?repository=123&deleted=1')
    assert.ok(history.json().some(({ pr }) => pr === '7'))
    assert.equal(statSync(join(published, originalRelease), { throwIfNoEntry: false }), undefined)
    passed = true
  })

import { spawn, spawnSync } from 'node:child_process'
import { createHash, createPublicKey, verify } from 'node:crypto'
import { cpSync, createWriteStream, readFileSync, readdirSync, mkdirSync, mkdtempSync, renameSync, rmSync, statfsSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'

import { replaceFile, stat } from './config.mjs'
import { activeConfig, hasRunningVersionStack, restartVersion, serviceCommand } from './deployment.mjs'
import { assertRootlessDocker, dockerRuntime } from './runtime.mjs'
import { activeVersion, codeDirectory, imageName, readJson, releaseDirectory, validateVersion, versionPath } from './releases.mjs'

const pendingFile = (root) => versionPath(root, 'pending-version')
const maintenanceFile = (root) => join(root, 'state', 'rate-policy', 'update-maintenance')
const catalogDirectory = (root) => join(root, 'state', 'public', '.preview-catalog')
const catalogBackup = (root) => join(root, '.local', 'update-catalog-backup')

export async function downloadAsset(source, asset, destination) {
  const response = await source.asset(asset)
  if (!response.ok || !response.body) throw new Error('无法下载版本产物。')
  const hash = createHash('sha256')
  let size = 0
  const verify = new Transform({
    transform(chunk, _encoding, callback) {
      size += chunk.length
      if (size > asset.size) return callback(new Error('下载产物超过声明大小。'))
      hash.update(chunk)
      callback(null, chunk)
    },
  })
  await pipeline(Readable.fromWeb(response.body), verify, createWriteStream(destination, { flags: 'wx', mode: 0o600 }))
  if (size !== asset.size || hash.digest('hex') !== asset.digest) throw new Error('下载产物的大小或 SHA-256 校验不一致。')
}

function command(executable, args) {
  const env = { ...process.env }
  delete env.PRBEACON_RELEASE_TOKEN
  const result = spawnSync(executable, executable === 'docker' ? dockerRuntime(args, env) : args, { env, encoding: 'utf8', timeout: 180000, maxBuffer: 4 * 1024 ** 2 })
  if (result.error || result.status !== 0) throw new Error(`${executable} ${args[0]} 执行失败。`)
  return result.stdout
}

function unpack(archive, destination) {
  const names = command('tar', ['-tzf', archive]).trimEnd().split('\n')
  const entries = command('tar', ['-tvzf', archive]).trimEnd().split('\n')
  // Release packages contain only code and documentation, never links or deployment state.
  const prefixes = /^(bootstrap|docs|examples|preview|scripts)\//
  const rootFiles = new Set(['compose.yaml', 'compose.release.yaml', 'Caddyfile', 'Caddyfile.routes', 'Dockerfile', '.dockerignore',
    '.env.example', 'requirements.txt', 'LICENSE', 'NOTICE', 'README.md', 'owners.example.json', 'repositories.example.json', 'prbeacon-version.json'])
  if (names.length !== entries.length || names.length > 4000 ||
      names.some((name, index) => !/^[-d]/.test(entries[index]) || !/^[A-Za-z0-9_./-]+$/.test(name) ||
        name.split('/').some((part) => part === '..' || part === '.') ||
        (!prefixes.test(name) && !rootFiles.has(name)))) {
    throw new Error('版本包包含不允许的文件或链接。')
  }
  // GNU tar's extraction can fail under systemd RestrictSUIDSGID (openat2).
  // Keep that protection and use the standard data filter, never a trusted filter.
  command('python3', ['-c',
    'import sys, tarfile\nwith tarfile.open(sys.argv[1], "r:gz") as package:\n package.extractall(sys.argv[2], filter="data")',
    archive, destination])
}

export async function withDeploymentLock(root, action) {
  mkdirSync(join(root, '.local'), { recursive: true, mode: 0o700 })
  const lock = spawn('flock', ['-n', '-E', '75', join(root, '.local', 'deployment.lock'),
    'sh', '-c', 'printf locked; cat >/dev/null'], { stdio: ['pipe', 'pipe', 'ignore'] })
  const exited = new Promise((resolve) => {
    lock.once('error', resolve)
    lock.once('close', resolve)
  })
  try {
    const ready = await Promise.race([
      new Promise((resolve) => lock.stdout.once('data', () => resolve(true))),
      exited.then(() => false),
    ])
    if (!ready) throw new Error('无法取得部署锁，请确认 flock 可用且没有其他部署或续期任务。')
    return await action()
  } finally {
    lock.stdin.destroy()
    await exited
  }
}

export function releaseSignaturePayload(repository, candidate) {
  if (typeof repository !== 'string' || !/^[a-z0-9-]+\/[a-z0-9_.-]+$/i.test(repository) ||
      !candidate.bundle || !candidate.image) throw new Error('发布签名元数据无效。')
  const { tag, sha, bundle, image } = validateVersion(candidate)
  for (const entry of [bundle, image]) {
    if (!Number.isSafeInteger(entry.size) || entry.size <= 0 || !/^[a-f0-9]{64}$/.test(entry.digest)) {
      throw new Error('发布签名元数据无效。')
    }
  }
  return Buffer.from(JSON.stringify(['prbeacon-release-v1', repository.toLowerCase(), tag, sha,
    bundle.size, bundle.digest, image.size, image.digest]))
}

async function verifyReleaseSignature(source, candidate, path, keyFile) {
  if (!keyFile || !isAbsolute(keyFile)) throw new Error('请先在服务器配置更新签名公钥 PRBEACON_UPDATE_PUBLIC_KEY_FILE。')
  if (candidate.signature?.size !== 64 || candidate.tag.startsWith('test-pr-')) {
    throw new Error('此版本缺少受信任的正式版或预览版签名。')
  }
  const key = createPublicKey(readFileSync(keyFile))
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('更新签名公钥必须为 Ed25519。')
  await downloadAsset(source, candidate.signature, path)
  if (!verify(null, releaseSignaturePayload(source.repository, candidate), key, readFileSync(path))) {
    throw new Error('版本签名无效，更新已拒绝。')
  }
}

// Compare the verified bundle with the installed release, never a PR title
// or a remote changed-files list. Unknown runtime files require a full switch.
function runtimeFiles(dir, host = dir) {
  const hash = createHash('sha256')
  const files = readdirSync(dir, { recursive: true }).sort()
  for (const required of ['compose.yaml', 'compose.release.yaml', 'Dockerfile', 'Caddyfile',
    'Caddyfile.routes', '.dockerignore', 'requirements.txt', 'preview/publish.py']) {
    if (!files.includes(required)) throw new Error('缺少运行文件。')
  }
  for (const path of files) {
    // Deployment options come from the active admin, even if Compose still
    // points at an older release. Compare the host script with that admin.
    const file = join(path === 'bootstrap/bin/deployment.mjs' ? host : dir, path)
    const info = stat(file)
    if (info?.isDirectory()) continue
    if (!info?.isFile()) throw new Error('版本目录包含非普通文件。')
    if (path === 'prbeacon-version.json' || path === 'README.md' || path === 'bootstrap/README.md' ||
        path.startsWith('bootstrap/admin-ui/dist/') || path.startsWith('docs/') ||
        ['bootstrap/bin/admin-service.mjs', 'bootstrap/bin/auto-updates.mjs', 'bootstrap/bin/update-install.mjs'].includes(path) ||
        /^bootstrap\/bin\/admin(?:-(?:access|access-login|audit|metrics|previews|visits))?\.mjs$/.test(path)) continue
    hash.update(JSON.stringify([path, info.mode & 0o111, info.size]))
    hash.update(readFileSync(file))
  }
  return hash.digest('hex')
}

function sameRuntime(root, before, code) {
  if (!before?.current) return false
  try {
    const installed = codeDirectory(root, before.current.stack ?? before.current)
    return runtimeFiles(installed, codeDirectory(root, before.current)) === runtimeFiles(code)
  } catch { return false }
}

export async function stageRelease(root, source, candidate, keyFile = process.env.PRBEACON_UPDATE_PUBLIC_KEY_FILE) {
  validateVersion(candidate)
  assertRootlessDocker()
  const releases = join(root, '.local', 'releases')
  mkdirSync(releases, { recursive: true, mode: 0o700 })
  const disk = statfsSync(releases)
  if (disk.bavail * disk.bsize < (candidate.bundle.size + candidate.image.size) * 3 + 512 * 1024 ** 2) {
    throw new Error('磁盘空间不足，无法下载并安装。')
  }
  const scratch = mkdtempSync(join(releases, 'staging-'))
  try {
    const bundle = join(scratch, 'bundle.tar.gz')
    const image = join(scratch, 'publisher.tar.gz')
    const code = join(scratch, 'code')
    await verifyReleaseSignature(source, candidate, join(scratch, 'release.sig'), keyFile)
    await downloadAsset(source, candidate.bundle, bundle)
    mkdirSync(code)
    unpack(bundle, code)
    const manifest = readJson(join(code, 'prbeacon-version.json'))
    const bundled = validateVersion(manifest)
    if (bundled.sha !== candidate.sha || bundled.tag !== candidate.tag) throw new Error('版本包与选中的提交不一致。')
    if (manifest.publisherUpdateProtocol !== 1) throw new Error('此版本不支持暂停发布和清理，无法安全热更新。')
    for (const path of ['compose.yaml', 'compose.release.yaml', 'Caddyfile', 'Caddyfile.routes',
      'bootstrap/bin/prbeacon.mjs', 'bootstrap/admin-ui/dist/index.html']) {
      if (!stat(join(code, path))?.isFile()) throw new Error('版本包缺少 ' + path)
    }
    const before = activeVersion(root)
    const destination = releaseDirectory(root, candidate.tag)
    if (stat(destination)) {
      const old = validateVersion(readJson(join(destination, 'prbeacon-version.json')))
      if (old.sha !== candidate.sha || [before?.current?.tag, before?.previous?.tag, before?.current?.stack?.tag, before?.previous?.stack?.tag].includes(candidate.tag)) {
        throw new Error('该版本目录已存在或正在用于回滚。请选择一个新的版本。')
      }
      rmSync(destination, { recursive: true })
    }
    if (sameRuntime(root, before, code)) {
      renameSync(code, destination)
      return { adminOnly: true }
    }
    await downloadAsset(source, candidate.image, image)
    const expectedImage = imageName(candidate.tag)
    const loaded = command('docker', ['load', '-i', image])
    if (!loaded.split(/\r?\n/).includes('Loaded image: ' + expectedImage)) {
      throw new Error('镜像包未提供所选版本的发布器镜像。')
    }
    command('docker', ['image', 'inspect', expectedImage])
    renameSync(code, destination)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

export function writeUpdateResult(root, result) {
  mkdirSync(join(root, '.local'), { recursive: true, mode: 0o700 })
  replaceFile(versionPath(root, 'update-result'), JSON.stringify({ ...result, at: Date.now() }), 0o600)
}

function writeInstalled(root, installed) {
  if (installed) replaceFile(versionPath(root, 'installed-version'), JSON.stringify(installed), 0o600)
  else rmSync(versionPath(root, 'installed-version'), { force: true })
}

function stopPublisher(root, version) {
  serviceCommand(root, activeConfig(root) || root, ['stop', 'publisher'], version)
}

function finishUpdate(root) {
  rmSync(pendingFile(root), { force: true })
  rmSync(maintenanceFile(root), { force: true })
  rmSync(catalogBackup(root), { force: true, recursive: true })
}

function restore(root, transaction, restartStack, stopStackPublisher) {
  if (transaction.catalog) {
    stopStackPublisher(root, transaction.candidate)
    const backup = catalogBackup(root)
    if (transaction.catalog === 'present' && !stat(backup)?.isDirectory()) {
      throw new Error('版本更新前的预览目录备份不可用。')
    }
    const catalog = catalogDirectory(root)
    rmSync(catalog, { force: true, recursive: true })
    if (transaction.catalog === 'present') {
      cpSync(backup, catalog, { recursive: true, preserveTimestamps: true })
      // Restore the original ownership rather than assigning restored SQLite files to the supervisor.
      const info = stat(catalog)
      if (`${info.uid}:${info.gid}` !== transaction.catalogOwner) {
        command('chown', ['-R', transaction.catalogOwner, catalog])
      }
    }
  }
  writeInstalled(root, transaction.before)
  if (transaction.stack) restartStack(root, transaction.before?.current ?? null)
  finishUpdate(root)
}

export async function activateRelease(root, candidate, startAdmin, {
  adminOnly = false, restartStack = restartVersion, stopStackPublisher = stopPublisher, stopAdmin, checkStack = () => hasRunningVersionStack(root),
} = {}) {
  const before = activeVersion(root)
  const current = { tag: candidate.tag, sha: candidate.sha }
  // Keep Compose (including later certificate reloads and rollback) pinned
  // to the release whose publisher image and mounts are actually running.
  if (adminOnly) current.stack = before.current.stack ?? before.current
  const transaction = { before, stack: !adminOnly && checkStack(), candidate: current }
  replaceFile(pendingFile(root), JSON.stringify(transaction), 0o600)
  try {
    if (transaction.stack) {
      mkdirSync(join(root, 'state', 'rate-policy'), { recursive: true, mode: 0o755 })
      replaceFile(maintenanceFile(root), 'paused\n', 0o644)
      stopStackPublisher(root, before?.current ?? null)
      const catalog = catalogDirectory(root)
      const info = stat(catalog)
      if (info?.isDirectory()) {
        cpSync(catalog, catalogBackup(root), { recursive: true, preserveTimestamps: true })
        transaction.catalog = 'present'
        transaction.catalogOwner = `${info.uid}:${info.gid}`
      } else {
        transaction.catalog = 'absent'
      }
      replaceFile(pendingFile(root), JSON.stringify(transaction), 0o600)
      restartStack(root, current)
    }
    await stopAdmin()
    await startAdmin(codeDirectory(root, current), current)
    writeInstalled(root, { current, previous: before?.current ?? null })
  } catch (error) {
    await stopAdmin()
    let rollbackError
    try {
      restore(root, transaction, restartStack, stopStackPublisher)
    } catch (rollback) {
      rollbackError = rollback
    }
    try {
      await startAdmin(codeDirectory(root, before?.current ?? null), before?.current ?? null)
    } catch (rollback) {
      rollbackError ??= rollback
    }
    writeUpdateResult(root, {
      phase: 'error',
      message: rollbackError ? `自动恢复未通过：${rollbackError.message}` : `更新失败，已恢复上一版。${error.message}`,
    })
    return
  }
  finishUpdate(root)
  writeUpdateResult(root, { phase: 'success', message: adminOnly ? '仅后台已更新，健康检查通过，上传和预览服务未重启。' : '版本已更新，健康检查通过。' })
}

export function recoverInterruptedUpdate(root) {
  const transaction = readJson(pendingFile(root))
  if (transaction) {
    restore(root, transaction, restartVersion, stopPublisher)
    writeUpdateResult(root, { phase: 'error', message: '上次更新意外中断，已恢复到切换前的版本。' })
  } else {
    finishUpdate(root)
    if (readJson(versionPath(root, 'update-result'))?.phase === 'running') {
      writeUpdateResult(root, { phase: 'error', message: '上次更新在下载或准备阶段中断，请重新检测后再试。' })
    }
  }
}

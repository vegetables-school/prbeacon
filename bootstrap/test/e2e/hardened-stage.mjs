import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { releaseSignaturePayload, stageRelease } from '../../bin/update-install.mjs'
import { readJson, releaseDirectory, validateVersion } from '../../bin/releases.mjs'

const [assets, root, sha] = process.argv.slice(2)
const version = validateVersion({ tag: 'preview-' + sha, sha })
const files = [readFileSync(join(assets, 'prbeacon-server.tar.gz')),
  readFileSync(join(assets, 'prbeacon-publisher-linux-amd64.tar.gz'))]
const asset = (id) => ({ id, size: files[id].length,
  digest: createHash('sha256').update(files[id]).digest('hex') })
const candidate = { ...version, bundle: asset(0), image: asset(1) }
const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const repository = 'example-org/prbeacon'
files.push(sign(null, releaseSignaturePayload(repository, candidate), privateKey))
candidate.signature = asset(2)
mkdirSync(root, { recursive: true, mode: 0o700 })
const keyFile = join(root, 'release.pub')
writeFileSync(keyFile, publicKey.export({ type: 'spki', format: 'pem' }), { mode: 0o600 })
const source = { repository, asset: async ({ id }) => new Response(files[id]) }
await assert.rejects(stageRelease(root, source, { ...candidate, signature: undefined }, keyFile), /缺少.*签名/)
await assert.rejects(stageRelease(root, { ...source, repository: 'other/repo' }, candidate, keyFile), /签名无效/)
await stageRelease(root, source, candidate, keyFile)
const installed = readJson(join(releaseDirectory(root, candidate.tag), 'prbeacon-version.json'))
assert.equal(installed.sha, sha)
assert.equal(installed.tag, candidate.tag)
console.log('Hardened signed extraction and Rootless image load passed; unsigned and wrong-repository packages rejected.')

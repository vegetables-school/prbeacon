import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const checkPeriod = 30_000
const sessionAge = 8 * 60 * 60 * 1000
const invitationAge = 24 * 60 * 60 * 1000
const enrollmentAge = 10 * 60 * 1000
const attemptWindow = 5 * 60 * 1000
const auditAge = 90 * 24 * 60 * 60 * 1000

export class AccountError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

const fail = (status, message) => { throw new AccountError(status, message) }
const token = () => randomBytes(32).toString('base64url')
const hash = (value) => createHash('sha256').update(value).digest('hex')
const validToken = (value) => typeof value === 'string' && /^[\w-]{43}$/.test(value)
const username = (value) => (typeof value === 'string' ? value.trim().toLowerCase() : '')
const matches = (left, right) => timingSafeEqual(Buffer.from(left), Buffer.from(right))

function asBase32(bytes) {
  let bits = 0
  let value = 0
  let result = ''
  for (const byte of bytes) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      bits -= 5
      result += alphabet[(value >>> bits) & 31]
    }
  }
  if (bits) result += alphabet[(value << (5 - bits)) & 31]
  return result
}

function totpStep(secret, input, now) {
  if (!/^\d{6}$/.test(input ?? '')) return -1
  const current = Math.floor(now / checkPeriod)
  const counter = Buffer.alloc(8)
  for (const step of [current, current - 1, current + 1]) {
    counter.writeBigUInt64BE(BigInt(step))
    const value = createHmac('sha1', secret).update(counter).digest()
    const offset = value.at(-1) & 15
    const code = String((value.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0')
    if (matches(input, code)) return step
  }
  return -1
}

function file(path) {
  try {
    const info = lstatSync(path)
    if (!info.isFile() || (info.mode & 0o077)) throw new Error('后台认证文件必须为私有普通文件。')
    return true
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

export function openAdminAccounts(directory) {
  const state = join(directory, '.local', 'admin-identity')
  mkdirSync(state, { recursive: true, mode: 0o700 })
  const info = lstatSync(state)
  if (!info.isDirectory() || (info.mode & 0o077)) throw new Error('后台认证目录权限必须为 0700。')
  const path = join(state, 'admin.sqlite')
  const keyPath = join(directory, '.local', 'admin-auth.key')
  const existing = file(path)
  if (!file(keyPath)) {
    if (existing) throw new Error('后台认证加密密钥缺失，请从备份恢复。')
    writeFileSync(keyPath, randomBytes(32), { mode: 0o600, flag: 'wx' })
  }
  const key = readFileSync(keyPath)
  if (key.length !== 32) throw new Error('后台认证加密密钥格式不正确。')
  if (!existing) closeSync(openSync(path, 'wx', 0o600))
  const db = new DatabaseSync(path)
  try {
    db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS users (
        name TEXT PRIMARY KEY, role TEXT NOT NULL CHECK (role IN ('owner','admin')),
        enabled INTEGER NOT NULL DEFAULT 1, secret TEXT, last_step INTEGER NOT NULL DEFAULT -1
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS users_unique_owner ON users(role) WHERE role = 'owner';
      CREATE TABLE IF NOT EXISTS invites (
        name TEXT PRIMARY KEY REFERENCES users(name), digest TEXT NOT NULL, expires INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS enrollments (
        name TEXT PRIMARY KEY, ticket TEXT UNIQUE NOT NULL, secret TEXT NOT NULL,
        invite_digest TEXT, expires INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS sessions (
        digest TEXT PRIMARY KEY, name TEXT NOT NULL REFERENCES users(name), expires INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS sessions_name ON sessions(name);
      CREATE TABLE IF NOT EXISTS recovery (
        digest TEXT PRIMARY KEY, name TEXT NOT NULL REFERENCES users(name)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS failures (
        scope TEXT PRIMARY KEY, window INTEGER NOT NULL, count INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS audit (
        id INTEGER PRIMARY KEY, at INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL,
        target TEXT NOT NULL, outcome TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS audit_at ON audit(at);
    `)
  } catch (error) {
    db.close()
    throw error
  }

  const get = (sql, ...values) => db.prepare(sql).get(...values)
  const run = (sql, ...values) => db.prepare(sql).run(...values)
  const all = (sql, ...values) => db.prepare(sql).all(...values)
  function transaction(operation) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = operation()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  function encrypt(secret, name) {
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, nonce)
    cipher.setAAD(Buffer.from(name))
    const encrypted = Buffer.concat([cipher.update(secret), cipher.final()])
    return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString('base64url')
  }

  function decrypt(value, name) {
    const raw = Buffer.from(value, 'base64url')
    const cipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12))
    cipher.setAAD(Buffer.from(name))
    cipher.setAuthTag(raw.subarray(12, 28))
    return Buffer.concat([cipher.update(raw.subarray(28)), cipher.final()])
  }

  let nextAuditCleanup = 0
  function audit(actor, action, target = '', outcome = 'success') {
    const now = Date.now()
    if (now >= nextAuditCleanup) {
      run('DELETE FROM audit WHERE at < ?', now - auditAge)
      nextAuditCleanup = now + 60 * 60 * 1000
    }
    run('INSERT INTO audit (at, actor, action, target, outcome) VALUES (?, ?, ?, ?, ?)',
      now, actor, action, target, outcome)
  }

  const initialized = () => Boolean(get("SELECT 1 FROM users WHERE role = 'owner' LIMIT 1"))

  function newEnrollment(name, invite = null) {
    const secret = randomBytes(20)
    const ticket = token()
    const expires = Date.now() + enrollmentAge
    run('DELETE FROM enrollments WHERE expires <= ?', Date.now())
    run('INSERT OR REPLACE INTO enrollments VALUES (?, ?, ?, ?, ?)', name, hash(ticket), encrypt(secret, name), invite, expires)
    return { ticket, secret: asBase32(secret), expires }
  }

  function enroll(name, invitation, setupAuthorized) {
    name = username(name)
    if (!/^[a-z0-9][a-z0-9_.-]{1,31}$/.test(name)) fail(400, '用户名须为 2–32 位字母、数字、点、下划线或连字符。')
    return transaction(() => {
      if (!initialized() && setupAuthorized) return newEnrollment(name)
      if (!validToken(invitation)) fail(403, '邀请已失效或不匹配。')
      const invite = get('SELECT invites.* FROM invites JOIN users USING(name) WHERE name = ? AND enabled = 1', name)
      if (!invite || invite.expires <= Date.now() || !matches(invite.digest, hash(invitation))) fail(403, '邀请已失效或不匹配。')
      return newEnrollment(name, invite.digest)
    })
  }

  function newSession(name) {
    const value = token()
    const expires = Date.now() + sessionAge
    run('DELETE FROM sessions WHERE expires <= ?', Date.now())
    run('INSERT INTO sessions VALUES (?, ?, ?)', hash(value), name, expires)
    audit(name, 'login')
    return { token: value, expires }
  }

  function limit(scope, now, ceiling = 6) {
    const window = Math.floor(now / attemptWindow)
    const count = get('SELECT count FROM failures WHERE scope = ? AND window = ?', scope, window)?.count ?? 0
    if (count >= ceiling) fail(429, '尝试次数过多，请稍后再试。')
    return () => {
      run(`
        INSERT INTO failures VALUES (?, ?, 1)
        ON CONFLICT(scope) DO UPDATE SET count = CASE WHEN window = excluded.window THEN count + 1 ELSE 1 END,
          window = excluded.window
      `, scope, window)
    }
  }

  const scopeFor = (action, member) => action + ':' + (member?.name ?? '*')

  function redeemTotp(member, code, now) {
    const step = member?.enabled && member.secret ? totpStep(decrypt(member.secret, member.name), code, now) : -1
    if (step < 0 || step <= member.last_step) return false
    run('UPDATE users SET last_step = ? WHERE name = ?', step, member.name)
    return true
  }

  function checkOwner(value, code) {
    const account = session(value)
    if (account?.role !== 'owner') fail(403, '此操作需要本机所有者权限。')
    const member = get('SELECT * FROM users WHERE name = ?', account.name)
    const scope = scopeFor('owner', member)
    const now = Date.now()
    const failure = limit(scope, now)
    if (!redeemTotp(member, code, now)) {
      failure()
      return undefined
    }
    run('DELETE FROM failures WHERE scope = ?', scope)
    return account.name
  }

  function authorizeOwner(value, code) {
    const owner = transaction(() => checkOwner(value, code))
    if (!owner) fail(403, '请输入一个新的 Authy 动态码。刚使用过的码不能重用。')
    return owner
  }

  function confirm(ticket, code) {
    return transaction(() => {
      const now = Date.now()
      const pending = validToken(ticket) && get('SELECT * FROM enrollments WHERE ticket = ? AND expires > ?', hash(ticket), now)
      if (!pending) fail(403, '绑定请求已失效，请重新开始。')
      const { name, invite_digest: invite } = pending
      const scope = 'enroll:' + name
      const failure = limit(scope, now)
      const member = get('SELECT * FROM users WHERE name = ?', name)
      const invitation = invite && get('SELECT digest FROM invites WHERE name = ? AND expires > ?', name, now)
      if (invite ? !member?.enabled || invitation?.digest !== invite : initialized()) fail(403, '绑定请求已失效，请重新开始。')
      const step = totpStep(decrypt(pending.secret, name), code, now)
      if (step < 0) {
        failure()
        return undefined
      }
      if (member) run('UPDATE users SET secret = ?, last_step = ? WHERE name = ?', pending.secret, step, name)
      else run("INSERT INTO users (name, role, secret, last_step) VALUES (?, 'owner', ?, ?)", name, pending.secret, step)
      run('DELETE FROM enrollments WHERE name = ?', name)
      run('DELETE FROM invites WHERE name = ?', name)
      run('DELETE FROM sessions WHERE name = ?', name)
      run('DELETE FROM failures WHERE scope IN (?, ?, ?)', scope, 'login:' + name, 'recover:' + name)
      run('DELETE FROM recovery WHERE name = ?', name)
      const recoveryCodes = Array.from({ length: 6 }, () => randomBytes(10).toString('hex'))
      for (const value of recoveryCodes) run('INSERT INTO recovery VALUES (?, ?)', hash(value), name)
      audit(name, 'bind-authy')
      return { ...newSession(name), recoveryCodes }
    })
  }

  function login(name, code) {
    name = username(name)
    return transaction(() => {
      const now = Date.now()
      const member = get('SELECT * FROM users WHERE name = ?', name)
      const scope = scopeFor('login', member)
      const failure = limit(scope, now, member ? 6 : 40)
      if (!redeemTotp(member, code, now)) {
        failure()
        return undefined
      }
      run('DELETE FROM failures WHERE scope = ?', scope)
      return newSession(name)
    })
  }

  function recovery(name, code) {
    name = username(name)
    return transaction(() => {
      const now = Date.now()
      const member = get('SELECT name, enabled FROM users WHERE name = ?', name)
      const scope = scopeFor('recover', member)
      const failure = limit(scope, now, member ? 6 : 40)
      const consumed = /^[a-f0-9]{20}$/.test(code ?? '') && member?.enabled &&
        run('DELETE FROM recovery WHERE name = ? AND digest = ?', name, hash(code)).changes === 1
      if (!consumed) {
        failure()
        return undefined
      }
      const digest = hash(token())
      run('UPDATE users SET secret = NULL WHERE name = ?', name)
      run('DELETE FROM sessions WHERE name = ?', name)
      run('DELETE FROM failures WHERE scope IN (?, ?, ?, ?)', scope, 'login:' + name, 'enroll:' + name, 'owner:' + name)
      run('INSERT OR REPLACE INTO invites VALUES (?, ?, ?)', name, digest, now + enrollmentAge)
      audit(name, 'recover-authy')
      return newEnrollment(name, digest)
    })
  }

  function invite(value, code, target) {
    const name = username(target)
    if (!/^[a-z0-9][a-z0-9_.-]{1,31}$/.test(name)) fail(400, '用户名须为 2–32 位字母、数字、点、下划线或连字符。')
    const result = transaction(() => {
      const member = get('SELECT role, enabled, secret FROM users WHERE name = ?', name)
      if (member?.role === 'owner' || (member?.enabled && member.secret)) fail(409, '此账号已启用。')
      const actor = checkOwner(value, code)
      if (!actor) return undefined
      const reissued = Boolean(member?.enabled && get('SELECT name FROM invites WHERE name = ?', name))
      const invitation = token()
      const expires = Date.now() + invitationAge
      run("INSERT INTO users (name, role) VALUES (?, 'admin') ON CONFLICT(name) DO UPDATE SET enabled = 1, secret = NULL", name)
      run('DELETE FROM enrollments WHERE name = ?', name)
      run('INSERT OR REPLACE INTO invites VALUES (?, ?, ?)', name, hash(invitation), expires)
      audit(actor, reissued ? 'reissue-invite' : 'invite-user', name)
      return { name, invitation, expires }
    })
    if (!result) fail(403, '请输入一个新的 Authy 动态码。刚使用过的码不能重用。')
    return result
  }

  function disable(value, code, target) {
    const name = username(target)
    const result = transaction(() => {
      const actor = checkOwner(value, code)
      if (!actor) return false
      const changed = run("UPDATE users SET enabled = 0, secret = NULL WHERE name = ? AND role = 'admin' AND enabled = 1", name)
      if (!changed.changes) fail(409, '只有已启用的普通管理员可以停用。')
      for (const table of ['invites', 'enrollments', 'sessions', 'recovery']) run('DELETE FROM ' + table + ' WHERE name = ?', name)
      audit(actor, 'disable-user', name)
      return true
    })
    if (!result) fail(403, '请输入一个新的 Authy 动态码。刚使用过的码不能重用。')
  }

  function consoleRecovery(value) {
    const name = username(value)
    return transaction(() => {
      const member = get("SELECT name FROM users WHERE name = ? AND role = 'owner' AND enabled = 1", name)
      if (!member) fail(404, '找不到本机后台所有者。')
      const recoveryCode = randomBytes(10).toString('hex')
      run('UPDATE users SET secret = NULL WHERE name = ?', name)
      for (const table of ['invites', 'enrollments', 'sessions', 'recovery']) run('DELETE FROM ' + table + ' WHERE name = ?', name)
      run('DELETE FROM failures WHERE scope IN (?, ?, ?, ?)', 'login:' + name, 'recover:' + name, 'owner:' + name, 'enroll:' + name)
      run('INSERT INTO recovery VALUES (?, ?)', hash(recoveryCode), name)
      audit('server-console', 'issue-owner-recovery', name)
      return recoveryCode
    })
  }

  function session(value) {
    if (!validToken(value)) return undefined
    return get(`
      SELECT users.name, users.role, sessions.expires FROM sessions JOIN users USING (name)
      WHERE sessions.digest = ? AND users.enabled = 1 AND sessions.expires > ?
    `, hash(value), Date.now())
  }

  function logout(value) {
    const account = session(value)
    if (!account) return
    transaction(() => {
      run('DELETE FROM sessions WHERE digest = ?', hash(value))
      audit(account.name, 'logout')
    })
  }

  function resetAfterRestore() {
    transaction(() => {
      for (const table of ['sessions', 'invites', 'enrollments', 'failures']) run('DELETE FROM ' + table)
      audit('server-console', 'restore-auth-state')
    })
  }

  function events({ actor = '', action = '', outcome = '' } = {}) {
    return all(`
      SELECT id, at, actor, action, target, outcome FROM audit WHERE at >= ?
        AND (? = '' OR actor = ?) AND (? = '' OR action = ?) AND (? = '' OR outcome = ?)
      ORDER BY id DESC LIMIT 100
    `, Date.now() - auditAge, actor, actor, action, action, outcome, outcome)
  }

  return {
    close: () => db.close(), initialized, enroll, confirm, login, session, logout, recovery, invite, disable, audit,
    consoleRecovery, resetAfterRestore, authorizeOwner, events,
    users: () => all(`
      SELECT users.name, role, enabled, secret IS NOT NULL AS enrolled,
        invites.expires AS inviteExpiresAt FROM users LEFT JOIN invites USING (name) ORDER BY role DESC, users.name
    `),
  }
}

import { closeSync, lstatSync, mkdirSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const retention = 90 * 24 * 60 * 60 * 1000

export function openAdminAudit(directory) {
  // Reuse the existing audit table without opening or migrating legacy login state.
  const state = join(directory, '.local', 'admin-identity')
  mkdirSync(state, { recursive: true, mode: 0o700 })
  const folder = lstatSync(state)
  if (!folder.isDirectory() || (folder.mode & 0o077)) throw new Error('审计目录权限必须为 0700。')
  const path = join(state, 'admin.sqlite')
  try {
    closeSync(openSync(path, 'wx', 0o600))
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
  }
  const file = lstatSync(path)
  if (!file.isFile() || (file.mode & 0o077)) throw new Error('审计数据库必须为私有普通文件。')

  const db = new DatabaseSync(path)
  try {
    db.exec(`
      PRAGMA busy_timeout = 3000;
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
  const expire = db.prepare('DELETE FROM audit WHERE at < ?')
  const insert = db.prepare('INSERT INTO audit (at, actor, action, target, outcome) VALUES (?, ?, ?, ?, ?)')
  const query = db.prepare(`
    SELECT id, at, actor, action, target, outcome FROM audit WHERE at >= ?
      AND (? = '' OR actor = ?) AND (? = '' OR action = ?) AND (? = '' OR outcome = ?)
    ORDER BY id DESC LIMIT 100
  `)
  let nextCleanup = 0
  return {
    record(actor, action, target, outcome) {
      const now = Date.now()
      if (now >= nextCleanup) {
        expire.run(now - retention)
        nextCleanup = now + 60 * 60 * 1000
      }
      insert.run(now, actor, action, target, outcome)
    },
    events({ actor, action, outcome }) {
      return query.all(Date.now() - retention, actor, actor, action, action, outcome, outcome)
    },
    close: () => db.close(),
  }
}

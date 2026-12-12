/**
 * 本地开发用的 D1 兼容绑定（node:sqlite 实现）。
 *
 * Cloudflare Workers 里 env.DB 是 D1 绑定；本地 Node 没有这个绑定，
 * 但项目的存储层只依赖 D1 的这组方法：
 *   prepare(sql).bind(...).first() / .all() / .run()、batch()、exec()
 * 因此用 Node 22.5+ 内置的 node:sqlite 实现一份，数据落在本地 sqlite 文件，
 * 与线上 DB_DRIVER=d1 / DB_FORMAT=map 的行为一致。
 */
import { DatabaseSync } from "node:sqlite"

type SqlValue = string | number | bigint | null | Uint8Array

function normalizeParam(v: any): SqlValue {
  if (v === undefined || v === null) return null
  if (typeof v === "boolean") return v ? 1 : 0
  if (v instanceof Uint8Array) return v
  if (v instanceof Date) return v.toISOString()
  if (typeof v === "object") return JSON.stringify(v)
  return v as SqlValue
}

class LocalD1Statement {
  constructor(
    private readonly db: DatabaseSync,
    private readonly sql: string,
    private readonly params: any[] = [],
  ) {}

  bind(...params: any[]) {
    return new LocalD1Statement(this.db, this.sql, params)
  }

  async first(column?: string) {
    const row: any = this.db.prepare(this.sql).get(...this.params.map(normalizeParam))
    if (!row) return null
    return column ? (row[column] ?? null) : row
  }

  async all() {
    const results = this.db.prepare(this.sql).all(...this.params.map(normalizeParam))
    return { success: true, results, meta: { changes: 0, rows_read: results.length } }
  }

  async run() {
    const info: any = this.db.prepare(this.sql).run(...this.params.map(normalizeParam))
    return {
      success: true,
      results: [],
      meta: { changes: Number(info?.changes ?? 0), last_row_id: Number(info?.lastInsertRowid ?? 0) },
    }
  }
}

export class LocalD1 {
  constructor(private readonly db: DatabaseSync) {}

  prepare(sql: string) {
    return new LocalD1Statement(this.db, sql)
  }

  async batch(statements: LocalD1Statement[]) {
    const out: any[] = []
    this.db.exec("BEGIN")
    try {
      for (const stmt of statements) out.push(await stmt.run())
      this.db.exec("COMMIT")
    } catch (err) {
      this.db.exec("ROLLBACK")
      throw err
    }
    return out
  }

  async exec(sql: string) {
    this.db.exec(sql)
    return { count: 0, duration: 0 }
  }

  async dump() {
    throw new Error("LocalD1.dump() is not supported in local dev")
  }
}

export function createLocalD1(file: string): LocalD1 {
  const db = new DatabaseSync(file)
  db.exec("PRAGMA journal_mode = WAL")
  db.exec("PRAGMA busy_timeout = 5000")
  return new LocalD1(db)
}

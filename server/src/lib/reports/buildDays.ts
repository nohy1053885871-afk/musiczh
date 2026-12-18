import db from '../../db.js'
import { DAY, bucket, queries } from './queries.js'

// 注册待回填行后再打开只读快照。比较版本的短写事务避免在重算时锁住埋点。
export function buildDay(day: number) {
  db.prepare('INSERT OR IGNORE INTO report_days(day) VALUES (?)').run(day)
  if (db.prepare('SELECT 1 FROM report_days WHERE day=? AND payload IS NOT NULL').pluck().get(day)) return 0
  const snapshot = db.transaction(() => {
    const { revision } = db.prepare('SELECT revision FROM report_days WHERE day=?').get(day) as { revision: number }
    const payload = Object.fromEntries(Object.entries(queries).map(([key, sql]) =>
      [key, db.prepare(sql).all(day, day + DAY - 1)]))
    return { revision, payload: JSON.stringify(payload) }
  })()
  return db.prepare('UPDATE report_days SET payload=? WHERE day=? AND revision=?')
    .run(snapshot.payload, day, snapshot.revision).changes
}

export function nextDay(now = Date.now()): number | undefined {
  const today = bucket(now)
  const days = Number(process.env.RETENTION_DAYS ?? 365)
  const rawBefore = db.prepare('SELECT raw_before FROM analytics_retention WHERE singleton=1').pluck().get() as number | undefined
  const cutoff = Math.max(rawBefore ?? 0, bucket(now - (Number.isFinite(days) && days > 0 ? days : 365) * DAY))
  db.prepare('DELETE FROM report_days WHERE day < ?').run(cutoff)
  for (const table of ['report_sessions', 'report_buttons', 'report_activity_days']) {
    db.prepare(`DELETE FROM ${table} WHERE day < ?`).run(cutoff)
  }
  const oldest = db.prepare('SELECT min(ts) AS ts FROM events WHERE ts >= ?').get(cutoff) as { ts: number | null }
  const pending = db.prepare('SELECT min(day) FROM report_activity_days WHERE ready=0 AND day>=?').pluck().get(cutoff) as number | null
  if (oldest.ts === null && pending === null) return
  const first = Math.min(oldest.ts === null ? today : bucket(oldest.ts), pending ?? today)
  const ready = new Set((db.prepare('SELECT day FROM report_days JOIN report_activity_days USING(day) WHERE payload IS NOT NULL AND ready=1').all() as { day: number }[]).map(r => r.day))
  for (let day = today - DAY; day >= first; day -= DAY) if (!ready.has(day)) return day
}

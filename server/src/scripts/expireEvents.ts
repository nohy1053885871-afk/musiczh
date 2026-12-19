import 'dotenv/config'
import db from '../db.js'
import { bucket, DAY } from '../lib/reports/queries.js'

const configured = Number(process.env.RETENTION_DAYS ?? 365)
const days = Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : 365
const cutoff = Date.now() - days * 86_400_000
process.on('disconnect', () => process.exit(0))

// 截止日的剩余数据走边界查询。标记先于物理回收，分批重试时仍有完整的读取路径。
const rawBefore = bucket(cutoff - 1) + DAY
db.prepare(`INSERT INTO analytics_retention VALUES(1,?)
  ON CONFLICT(singleton) DO UPDATE SET raw_before=max(raw_before,excluded.raw_before)`).run(rawBefore)

for (const table of ['events', 'failures', 'site_access_events']) {
  const purge = db.prepare(`DELETE FROM ${table} WHERE id IN
    (SELECT id FROM ${table} WHERE ts < ? ORDER BY ts LIMIT 500)`)
  let removed = 0
  for (; ;) {
    const { changes } = purge.run(cutoff)
    removed += changes
    if (changes < 500) break
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  console.log('[retention]', table, { cutoff, removed })
}

for (const table of ['report_days', 'report_activity_days', 'report_perf_days', 'report_visitor_day_state', 'report_list_days', 'overview_daily_metrics']) {
  db.prepare(`DELETE FROM ${table} WHERE day < ?`).run(rawBefore)
}
const cleanup = [
  ['report_visitor_days', 'day,visitor_id', 'day < ?', rawBefore],
  ['report_sessions', 'day,visitor_id,session_id', 'day < ?', rawBefore],
  ['report_buttons', 'day,event,visitor_id', 'day < ?', rawBefore],
  ['overview_daily_visitors', 'day,visitor_id', 'day < ?', rawBefore],
  ['overview_file_upload_state', 'upload_event_id', 'upload_ts < ?', cutoff],
] as const
for (const [table, keys, condition, limit] of cleanup) {
  const purge = db.prepare(`DELETE FROM ${table} WHERE (${keys}) IN
    (SELECT ${keys} FROM ${table} WHERE ${condition} LIMIT 500)`)
  while (purge.run(limit).changes === 500) {
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}
// 每个文件仍有原始事件时保留其关联；扫描主键时分段，避免重复从头扫描。
let cursor = ''
while (true) {
  const ids = db.prepare('SELECT file_id FROM overview_file_state WHERE file_id>? ORDER BY file_id LIMIT 500')
    .pluck().all(cursor) as string[]
  if (!ids.length) break
  const last = ids[ids.length - 1]
  db.prepare(`DELETE FROM overview_file_state WHERE file_id>? AND file_id<=? AND updated_at<?
    AND NOT EXISTS(SELECT 1 FROM events WHERE events.file_id=overview_file_state.file_id)`).run(cursor, last, cutoff)
  cursor = last
  await new Promise(resolve => setTimeout(resolve, 50))
}
process.disconnect?.()

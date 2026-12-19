import type Database from 'better-sqlite3'
import { DAY_MS, dayBucket } from './shared.js'
import type { CountRow } from '../reports/listQueries.js'

export function uploadStateCounts(db: Database.Database, from: number, to: number, fullStart: number, fullEnd: number) {
  const totals: Record<string, number> = {}
  const add = (status: string, n: number) => { totals[status] = (totals[status] ?? 0) + n }
  const statement = db.prepare('SELECT status,count(*) AS n FROM overview_file_upload_state WHERE upload_ts BETWEEN ? AND ? GROUP BY status')
  const read = (left: number, right: number) => {
    if (left > right) return
    for (const row of statement.all(left, right) as { status: string; n: number }[]) add(row.status, row.n)
  }
  const available = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='report_list_days'").get()
  if (!available || process.env.REPORT_READ_MODE === 'raw' || (process.env.REPORT_RAW_REPORTS ?? '').split(',').includes('lists')) {
    read(from, to); return totals
  }
  const oldest = db.prepare('SELECT min(upload_ts) FROM overview_file_upload_state').pluck().get() as number | null
  if (oldest === null) return totals
  const start = Math.max(fullStart, dayBucket(oldest - 1) + DAY_MS)
  if (fullEnd <= start) { read(from, to); return totals }
  let cursor = from
  for (const row of db.prepare('SELECT day,payload FROM report_list_days WHERE day>=? AND day<? AND payload IS NOT NULL ORDER BY day').iterate(start, fullEnd) as Iterable<{ day: number; payload: string }>) {
    read(cursor, row.day - 1)
    for (const count of JSON.parse(row.payload).uploads as CountRow[]) {
      if (count.event === 'upload_attempt' && count.status && count.status !== 'legacy') add(count.status, count.n)
    }
    cursor = row.day + DAY_MS
  }
  read(cursor, to)
  return totals
}

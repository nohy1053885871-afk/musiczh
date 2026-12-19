import db from '../../db.js'
import { DAY, bucket } from './queries.js'
import { listQueries, type ListKind, type CountRow } from './listQueries.js'
import { useRawRows } from './readMode.js'

export function buildListDay(day: number) {
  db.prepare('INSERT OR IGNORE INTO report_list_days(day) VALUES(?)').run(day)
  const snapshot = db.transaction(() => {
    const state = db.prepare('SELECT revision,payload IS NOT NULL AS ready FROM report_list_days WHERE day=?').get(day) as { revision: number; ready: number }
    if (state.ready) return null
    return {
      revision: state.revision, payload: JSON.stringify(Object.fromEntries(
        Object.entries(listQueries).map(([kind, sql]) => [kind, db.prepare(sql).all(day, day + DAY - 1)]),
      ))
    }
  })()
  if (snapshot) db.prepare('UPDATE report_list_days SET payload=? WHERE day=? AND revision=?').run(snapshot.payload, day, snapshot.revision)
}

export function nextListDay(now = Date.now()) {
  const old = db.prepare('SELECT min(ts) FROM (SELECT min(ts) ts FROM events UNION ALL SELECT min(ts) FROM failures)').pluck().get() as number | null
  if (old === null) return
  const cutoff = db.prepare('SELECT raw_before FROM analytics_retention WHERE singleton=1').pluck().get() as number | undefined
  const first = Math.max(bucket(old), cutoff ?? bucket(old))
  const ready = new Set(db.prepare('SELECT day FROM report_list_days WHERE payload IS NOT NULL').pluck().all() as number[])
  for (let day = bucket(now) - DAY; day >= first; day -= DAY)if (!ready.has(day)) return day
}

export function listRows(kind: ListKind, from: number, to: number): CountRow[] | null {
  return db.transaction(() => {
    const raw = db.prepare(listQueries[kind])
    if (useRawRows('lists')) return null
    const oldest = db.prepare('SELECT min(ts) FROM (SELECT min(ts) ts FROM events UNION ALL SELECT min(ts) FROM failures)').pluck().get() as number | null
    if (oldest === null || oldest > to) return []
    const start = Math.max(from, oldest)
    const rawBefore = db.prepare('SELECT raw_before FROM analytics_retention WHERE singleton=1').pluck().get() as number | undefined
    const first = Math.max(bucket(start - 1) + DAY, rawBefore ?? 0), end = Math.min(bucket(to + 1), bucket(Date.now()))
    const expected = Math.max(0, (end - first) / DAY)
    if (expected && db.prepare('SELECT count(*) FROM report_list_days WHERE day>=? AND day<? AND payload IS NOT NULL').pluck().get(first, end) !== expected) return null
    const rows: CountRow[] = []
    let cursor = start
    const append = (part: CountRow[]) => { for (const row of part) rows.push(row) }
    for (const item of db.prepare('SELECT day,payload FROM report_list_days WHERE day>=? AND day<? AND payload IS NOT NULL ORDER BY day').iterate(first, end) as Iterable<{ day: number; payload: string }>) {
      if (item.day > cursor) append(raw.all(cursor, item.day - 1) as CountRow[])
      append(JSON.parse(item.payload)[kind])
      cursor = item.day + DAY
    }
    if (cursor <= to) append(raw.all(cursor, to) as CountRow[])
    return rows
  })()
}

export function countRows(rows: CountRow[], filter: (row: CountRow) => boolean) {
  return rows.reduce((sum, row) => sum + (filter(row) ? row.n : 0), 0)
}
export function groupCounts(rows: CountRow[], key: 'reason' | 'kind' | 'code') {
  const counts = new Map<string | null, number>()
  for (const row of rows) {
    const value = row[key] ?? null
    counts.set(value, (counts.get(value) ?? 0) + row.n)
  }
  return [...counts].map(([value, n]) => ({ value, n })).sort((a, b) => b.n - a.n || String(a.value ?? '').localeCompare(String(b.value ?? '')))
}

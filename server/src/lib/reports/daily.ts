import { useRawRows } from './readMode.js'
import db from '../../db.js'
import { DAY, bucket, queries, type Report } from './queries.js'

type Row = Record<string, any>

// 同一个 WAL 快照中拼接完整日和首尾不足一天的原始数据。
export function reportRows(report: Report, from: number, to: number): Row[] {
  return db.transaction(() => {
    const raw = db.prepare(queries[report])
    const first = bucket(from - 1) + DAY
    const end = bucket(to + 1)
    if (end <= first) return raw.all(from, to) as Row[]
    if (useRawRows(report)) return raw.all(from, to) as Row[]
    const saved = db.prepare('SELECT day, payload FROM report_days WHERE day >= ? AND day < ? AND payload IS NOT NULL ORDER BY day')
      .all(first, end) as { day: number; payload: string }[]
    const rows: Row[] = []
    const append = (part: Iterable<Row>) => { for (const row of part) rows.push(row) }
    let cursor = from
    for (const item of saved) {
      if (item.day > cursor) append(raw.iterate(cursor, item.day - 1) as Iterable<Row>)
      append(JSON.parse(item.payload)[report])
      cursor = item.day + DAY
    }
    if (cursor <= to) append(raw.iterate(cursor, to) as Iterable<Row>)
    return rows
  })()
}

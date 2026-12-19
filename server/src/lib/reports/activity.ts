import { useRawRows } from './readMode.js'
import db from '../../db.js'
import { DAY, bucket } from './queries.js'

// 日访客事实以会话为粒度，读取区间时仍能精确跨日去重。
// 首末行存原始事件 ID，避免复制 UA、IP、页面和 referrer。
const sessions = `
  WITH ranked AS (
    SELECT id, ts, visitor_id, session_id, event,
      row_number() OVER (PARTITION BY visitor_id,session_id ORDER BY ts,id) AS first,
      row_number() OVER (PARTITION BY visitor_id,session_id ORDER BY ts DESC,id) AS last,
      row_number() OVER (PARTITION BY visitor_id,session_id,event ORDER BY ts,id) AS first_event
    FROM events WHERE ts BETWEEN ? AND ?
  )
  SELECT visitor_id, session_id, count(*) AS n,
         max(CASE WHEN first=1 THEN id END) AS first_id,
         max(CASE WHEN last=1 THEN id END) AS last_id,
         max(CASE WHEN event='pageview' AND first_event=1 THEN id END) AS pv_id
    FROM ranked GROUP BY visitor_id,session_id`
const buttons = `
  SELECT event,visitor_id,count(*) AS n FROM events WHERE ts BETWEEN ? AND ?
    AND (substr(event,-6)='_click' OR substr(event,-5)='_view' OR substr(event,-8)='_confirm'
      OR substr(event,-6)='_close' OR substr(event,-8)='_dismiss')
    GROUP BY event,visitor_id`
const facts = {
  sessions: { sql: sessions, columns: 'visitor_id,session_id,n,first_id,last_id,pv_id' },
  buttons: { sql: buttons, columns: 'event,visitor_id,n' },
}
type Kind = keyof typeof facts

export function buildActivity(day: number) {
  db.prepare('INSERT OR IGNORE INTO report_activity_days(day) VALUES (?)').run(day)
  if (db.prepare('SELECT ready FROM report_activity_days WHERE day=?').pluck().get(day)) return
  const revision = db.prepare('UPDATE report_activity_days SET ready=0,revision=revision+1 WHERE day=? RETURNING revision').pluck().get(day) as number
  const ownsDay = db.prepare('SELECT 1 FROM report_activity_days WHERE day=? AND revision=?')
  for (const kind of Object.keys(facts) as Kind[]) {
    const { sql, columns } = facts[kind]
    db.exec('DROP TABLE IF EXISTS temp.report_build')
    db.prepare('CREATE TEMP TABLE report_build AS ' + sql).run(day, day + DAY - 1)
    // 工作表断开与主库的长读快照，按固定行数发布，未就绪版本对读者不可见。
    const cleared = db.transaction(() => {
      if (!ownsDay.get(day, revision)) return false
      db.prepare(`DELETE FROM report_${kind} WHERE day=?`).run(day)
      return true
    }).immediate()
    if (!cleared) return
    const copy = db.prepare(`INSERT INTO report_${kind}(day,${columns})
      SELECT ?,${columns} FROM temp.report_build WHERE rowid BETWEEN ? AND ?`)
    const size = (db.prepare('SELECT max(rowid) FROM temp.report_build').pluck().get() as number) ?? 0
    const copyBatch = db.transaction((id: number) => {
      if (!ownsDay.get(day, revision)) return false
      copy.run(day, id, id + 499)
      return true
    })
    for (let id = 1; id <= size; id += 500) {
      if (!copyBatch.immediate(id)) return
    }
  }
  db.exec('DROP TABLE IF EXISTS temp.report_build')
  db.prepare('UPDATE report_activity_days SET ready=1 WHERE day=? AND revision=?').run(day, revision)
}

// 调用方用一个 read transaction 覆盖分区选择、边界查询和最终结果。
export function activityRange(kind: Kind, from: number, to: number) {
  const first = bucket(from - 1) + DAY
  const end = bucket(to + 1)
  const { sql, columns } = facts[kind]
  const table = 'temp.range_' + kind
  db.exec('DROP TABLE IF EXISTS ' + table)
  db.exec(`CREATE TEMP TABLE ${table} AS SELECT ${columns} FROM report_${kind} WHERE 0`)
  const raw = db.prepare(`INSERT INTO ${table} ${sql}`)
  if (useRawRows(kind)) { raw.run(from, to); return { sql: `SELECT ${columns} FROM ${table}`, params: [] as number[] } }
  const ready = db.prepare('SELECT day FROM report_activity_days WHERE ready=1 AND day>=? AND day<? ORDER BY day')
    .pluck().all(first, end) as number[]
  let cursor = from
  for (const day of ready) {
    if (day > cursor) raw.run(cursor, day - 1)
    cursor = day + DAY
  }
  if (cursor <= to) raw.run(cursor, to)
  return { sql: `SELECT ${columns} FROM ${table} UNION ALL
    SELECT ${columns} FROM report_${kind}
    JOIN report_activity_days USING(day) WHERE ready=1 AND day>=? AND day<?`, params: [first,end] }
}

export function buttonRows(from: number, to: number) {
  return db.transaction(() => {
    const range = activityRange('buttons', from, to)
    return db.prepare(`SELECT event,sum(n) AS pv,count(DISTINCT visitor_id) AS uv
      FROM (${range.sql}) GROUP BY event ORDER BY pv DESC`).all(...range.params) as { event: string; pv: number; uv: number }[]
  })()
}

import db from '../../db.js'
import { parseUA } from '../ua.js'
import { classifyChannel } from '../channel.js'
import { DAY, bucket } from './queries.js'
import { useRawRows } from './readMode.js'
import { activityRange } from './activity.js'

let functionsReady = false
function registerFunctions() {
  if (functionsReady) return
  db.function('visitor_device', { deterministic: true }, (ua: string | null) => JSON.stringify(parseUA(ua)))
  db.function('visitor_channel', { deterministic: true }, classifyChannel)
  functionsReady = true
}

const columns = 'visitor_id,first_ts,last_ts,events,first_id,last_id,pv_id,pv_ts,device,channel'
const source = `WITH ranked AS (
  SELECT visitor_id,id,ts,event,
    row_number() OVER (PARTITION BY visitor_id ORDER BY ts,id) AS first,
    row_number() OVER (PARTITION BY visitor_id ORDER BY ts DESC,id) AS last,
    row_number() OVER (PARTITION BY visitor_id ORDER BY event='pageview' DESC,ts,id) AS first_pv
  FROM events WHERE ts BETWEEN ? AND ?
), agg AS (
  SELECT visitor_id,min(ts) AS first_ts,max(ts) AS last_ts,count(*) AS events,
    max(CASE WHEN first=1 THEN id END) AS first_id,
    max(CASE WHEN last=1 THEN id END) AS last_id,
    max(CASE WHEN first_pv=1 AND event='pageview' THEN id END) AS pv_id
  FROM ranked GROUP BY visitor_id
)
SELECT a.*,p.ts AS pv_ts,visitor_device(l.ua) AS device,
  visitor_channel(json_extract(p.props,'$.referrer')) AS channel
FROM agg a JOIN events l ON l.id=a.last_id LEFT JOIN events p ON p.id=a.pv_id`

export function buildVisitorDay(day: number) {
  registerFunctions()
  db.prepare('INSERT OR IGNORE INTO report_visitor_day_state(day) VALUES(?)').run(day)
  if (db.prepare('SELECT ready FROM report_visitor_day_state WHERE day=?').pluck().get(day)) return
  const revision = db.prepare('UPDATE report_visitor_day_state SET revision=revision+1,ready=0 WHERE day=? RETURNING revision').pluck().get(day)
  db.exec('DROP TABLE IF EXISTS temp.visitor_build')
  db.prepare('CREATE TEMP TABLE visitor_build AS ' + source).run(day, day + DAY - 1)
  const owns = db.prepare('SELECT 1 FROM report_visitor_day_state WHERE day=? AND revision=?')
  const cleared = db.transaction(() => {
    if (!owns.get(day, revision)) return false
    db.prepare('DELETE FROM report_visitor_days WHERE day=?').run(day)
    return true
  }).immediate()
  if (!cleared) return
  const copy = db.prepare(`INSERT INTO report_visitor_days(day,${columns})
    SELECT ?,${columns} FROM temp.visitor_build WHERE rowid BETWEEN ? AND ?`)
  const size = (db.prepare('SELECT max(rowid) FROM temp.visitor_build').pluck().get() as number | null) ?? 0
  const batch = db.transaction((id: number) => {
    if (!owns.get(day, revision)) return false
    copy.run(day, id, id + 499)
    return true
  })
  for (let id = 1; id <= size; id += 500) if (!batch.immediate(id)) return
  db.exec('DROP TABLE temp.visitor_build')
  db.prepare('UPDATE report_visitor_day_state SET ready=1 WHERE day=? AND revision=?').run(day, revision)
}

export function nextVisitorDay(now = Date.now()) {
  const oldest = db.prepare('SELECT min(ts) FROM events').pluck().get() as number | null
  if (oldest === null) return
  const cutoff = db.prepare('SELECT raw_before FROM analytics_retention WHERE singleton=1').pluck().get() as number | undefined
  const first = Math.max(bucket(oldest), cutoff ?? bucket(oldest))
  const ready = new Set(db.prepare('SELECT day FROM report_visitor_day_state WHERE ready=1').pluck().all() as number[])
  for (let day = bucket(now) - DAY; day >= first; day -= DAY) if (!ready.has(day)) return day
}

function materializeRange(from: number, to: number) {
  registerFunctions()
  db.exec('DROP TABLE IF EXISTS temp.range_visitor_facts')
  db.exec(`CREATE TEMP TABLE range_visitor_facts AS SELECT ${columns} FROM report_visitor_days WHERE 0`)
  const raw = db.prepare('INSERT INTO temp.range_visitor_facts ' + source)
  if (useRawRows('sessions') || useRawRows('visitors')) { raw.run(from, to); return {sql:`SELECT ${columns} FROM temp.range_visitor_facts`,params:[] as number[]} }
  const first = bucket(from - 1) + DAY, end = bucket(to + 1)
  const ready = db.prepare('SELECT day FROM report_visitor_day_state WHERE day>=? AND day<? AND ready=1 ORDER BY day').pluck().all(first, end) as number[]
  let cursor = from
  for (const day of ready) {
    if (day > cursor) raw.run(cursor, day - 1)
    cursor = day + DAY
  }
  if (cursor <= to) raw.run(cursor, to)
  return {sql:`SELECT ${columns} FROM temp.range_visitor_facts UNION ALL
    SELECT ${columns} FROM report_visitor_days JOIN report_visitor_day_state USING(day)
    WHERE ready=1 AND day>=? AND day<?`,params:[first,end]}
}

// Only the final page joins raw event details. Exact cross-day session deduplication
// still uses the existing daily visitor/session facts.
export function materializeVisitors(from: number,to: number) {
  const visitors=materializeRange(from,to)
  const sessions=activityRange('sessions',from,to)
  db.exec('DROP TABLE IF EXISTS temp.report_visitors')
  // Fixed-width positive timestamps and event IDs preserve the exact (ts,id)
  // ordering. Carrying the low-cardinality metadata with the key avoids three
  // separate visitor window sorts and raw joins across the entire interval.
  db.prepare(`CREATE TEMP TABLE report_visitors AS
    WITH agg AS (
      SELECT visitor_id,min(first_ts) AS first_ts,max(last_ts) AS last_ts,sum(events) AS events,
        min(printf('%020lld%020lld',first_ts,first_id)) AS first_key,
        max(printf('%020lld%020lld',last_ts,last_id)||device) AS last_key,
        min(CASE WHEN pv_id IS NOT NULL THEN printf('%020lld%020lld',pv_ts,pv_id)||channel END) AS pv_key
      FROM (${visitors.sql}) GROUP BY visitor_id
    ), sessions AS (
      SELECT visitor_id,count(DISTINCT session_id) AS sessions FROM (${sessions.sql}) GROUP BY visitor_id
    )
    SELECT agg.visitor_id,first_ts,last_ts,events,coalesce(sessions.sessions,0) AS sessions,
      cast(substr(first_key,21,20) AS integer) AS f,cast(substr(last_key,21,20) AS integer) AS l,
      CASE WHEN pv_key IS NOT NULL THEN cast(substr(pv_key,21,20) AS integer) END AS p,
      substr(last_key,41) AS device,coalesce(substr(pv_key,41),'直接访问') AS channel
    FROM agg LEFT JOIN sessions USING(visitor_id)`).run(...visitors.params,...sessions.params)
}

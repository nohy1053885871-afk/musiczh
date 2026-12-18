import { activityRange } from '../lib/reports/activity.js'
import { Hono } from 'hono'
import { z } from 'zod'
import db from '../db.js'
import { requireAdmin } from '../middleware/auth.js'
import { parseUA } from '../lib/ua.js'
import { parseTimeRange } from '../lib/timeRange.js'
import { classifyChannel } from '../lib/channel.js'

const adminVisitors = new Hono()
adminVisitors.use('*', requireAdmin)

const ListQuery = z.object({
  q: z.string().max(64).optional(),
  browser: z.string().max(64).optional(),
  os: z.string().max(64).optional(),
  device_type: z.string().max(32).optional(),
  channel: z.string().max(32).optional(),
  page: z.coerce.number().int().min(1).default(1),
  size: z.coerce.number().int().min(1).max(200).default(10),
})

// TEMP 表随当前只读报表连接销毁。筛选和排序在 SQLite 内执行。
db.function('visitor_device', { deterministic: true }, (ua: string | null) => JSON.stringify(parseUA(ua)))
db.function('visitor_channel', { deterministic: true }, classifyChannel)

adminVisitors.get('/', (c) => {
  const { from, to, range } = parseTimeRange(c)
  const parsed = ListQuery.safeParse(Object.fromEntries(new URL(c.req.url).searchParams))
  if (!parsed.success) return c.json({ error: 'invalid_query', detail: parsed.error.issues }, 400)
  const { q, browser, os, device_type, channel, page, size } = parsed.data

  db.transaction(() => {
    activityRange('sessions',from,to)
    db.exec(`DROP TABLE IF EXISTS temp.report_visitors;
      CREATE TEMP TABLE report_visitors AS
      WITH ranked AS (
        SELECT s.*, f.ts AS first_ts,l.ts AS last_ts,p.ts AS pv_ts,
          row_number() OVER (PARTITION BY s.visitor_id ORDER BY f.ts,s.first_id) AS first,
          row_number() OVER (PARTITION BY s.visitor_id ORDER BY l.ts DESC,s.last_id) AS last,
          row_number() OVER (PARTITION BY s.visitor_id ORDER BY p.ts IS NULL,p.ts,s.pv_id) AS first_pv
          FROM temp.range_sessions s JOIN events f ON f.id=s.first_id
          JOIN events l ON l.id=s.last_id LEFT JOIN events p ON p.id=s.pv_id
      ), agg AS (
        SELECT visitor_id,min(first_ts) AS first_ts,max(last_ts) AS last_ts,
          count(DISTINCT session_id) AS sessions,sum(n) AS events,
          max(CASE WHEN first=1 THEN first_id END) AS f,
          max(CASE WHEN last=1 THEN last_id END) AS l,
          max(CASE WHEN first_pv=1 THEN pv_id END) AS p
          FROM ranked GROUP BY visitor_id
      )
      SELECT a.visitor_id,a.first_ts,a.last_ts,a.sessions,a.events,l.ua,l.ip,f.page AS first_page,
         json_extract(p.props,'$.referrer') AS referrer,visitor_device(l.ua) AS device,
         visitor_channel(json_extract(p.props,'$.referrer')) AS channel
       FROM agg a JOIN events l ON l.id=a.l JOIN events f ON f.id=a.f LEFT JOIN events p ON p.id=a.p`)
  })()
  const columns = {
    browser: "json_extract(device,'$.browser')", os: "json_extract(device,'$.os')",
    device_type: "json_extract(device,'$.device_type')", channel: 'channel',
  }
  const filters: string[] = []
  const params: string[] = []
  for (const [key,value] of Object.entries({ browser, os, device_type, channel })) {
    if (value) { filters.push(columns[key as keyof typeof columns] + ' = ?'); params.push(value) }
  }
  if (q) { filters.push('instr(lower(visitor_id),lower(?)) > 0'); params.push(q) }
  const where = filters.length ? ' WHERE ' + filters.join(' AND ') : ''
  const total = (db.prepare('SELECT COUNT(*) AS n FROM temp.report_visitors' + where).get(...params) as { n:number }).n
  const rows = db.prepare(`SELECT visitor_id,first_ts,last_ts,sessions,events,ua,ip,first_page,referrer,channel,
    ${columns.browser} AS browser,${columns.os} AS os,${columns.device_type} AS device_type
    FROM temp.report_visitors ${where} ORDER BY last_ts DESC,visitor_id LIMIT ? OFFSET ?`)
    .all(...params,size,(page-1)*size)
  const distinctOf = (key: keyof typeof columns) => db.prepare(
    `SELECT DISTINCT ${columns[key]} FROM temp.report_visitors ORDER BY 1`,
  ).pluck().all()
  return c.json({
    range,
    from,
    to,
    total,
    page,
    size,
    rows,
    options: {
      browsers: distinctOf('browser'),
      os: distinctOf('os'),
      device_types: distinctOf('device_type'),
      channels: distinctOf('channel'),
    },
  })
})

adminVisitors.get('/:id', (c) => {
  const visitorId = c.req.param('id')
  if (!visitorId) return c.json({ error: 'invalid_id' }, 400)

  const summary = db
    .prepare(
      `SELECT visitor_id,
              MIN(ts) AS first_ts,
              MAX(ts) AS last_ts,
              COUNT(DISTINCT session_id) AS sessions,
              COUNT(*) AS events
         FROM events
        WHERE visitor_id = ?
        GROUP BY visitor_id`,
    )
    .get(visitorId) as
    | { visitor_id: string; first_ts: number; last_ts: number; sessions: number; events: number }
    | undefined
  if (!summary) return c.json({ error: 'not_found' }, 404)

  const lastEvt = db
    .prepare(`SELECT ua, ip FROM events WHERE visitor_id = ? ORDER BY ts DESC LIMIT 1`)
    .get(visitorId) as { ua: string | null; ip: string | null } | undefined

  const firstEvt = db
    .prepare(`SELECT page FROM events WHERE visitor_id = ? ORDER BY ts ASC LIMIT 1`)
    .get(visitorId) as { page: string | null } | undefined

  const firstPv = db
    .prepare(
      `SELECT json_extract(props,'$.referrer') AS referrer
         FROM events WHERE visitor_id = ? AND event = 'pageview' ORDER BY ts ASC LIMIT 1`,
    )
    .get(visitorId) as { referrer: string | null } | undefined

  const timeline = db
    .prepare(
      `SELECT id, ts, event, page, session_id, app_ver, props
         FROM events
        WHERE visitor_id = ?
        ORDER BY ts DESC
        LIMIT 200`,
    )
    .all(visitorId) as Array<{
      id: number; ts: number; event: string; page: string | null
      session_id: string; app_ver: string | null; props: string | null
    }>

  const dev = parseUA(lastEvt?.ua ?? null)
  return c.json({
    ...summary,
    ua: lastEvt?.ua ?? null,
    ip: lastEvt?.ip ?? null,
    first_page: firstEvt?.page ?? null,
    referrer: firstPv?.referrer ?? null,
    browser: dev.browser,
    os: dev.os,
    device_type: dev.device_type,
    channel: classifyChannel(firstPv?.referrer ?? null),
    timeline: timeline.map((e) => ({
      ...e,
      props: e.props ? JSON.parse(e.props) : null,
    })),
  })
})

export default adminVisitors

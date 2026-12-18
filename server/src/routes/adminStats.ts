import legacy from './adminLegacyStats.js'
import performanceReports from './adminPerformance.js'
import { buttonRows } from '../lib/reports/activity.js'
import { reportRows } from '../lib/reports/daily.js'
import { Hono } from 'hono'
import { z } from 'zod'
import db from '../db.js'
import { requireAdmin } from '../middleware/auth.js'
import { parseUA } from '../lib/ua.js'
import { parseTimeRange } from '../lib/timeRange.js'
import { getBrowserCompatStats } from '../lib/browserCompatStats.js'

// 启动时算一次本地时区相对 UTC 的偏移（ms）。
// SQLite 没有时区函数，纯 ts/86400000 切桶按 UTC 0 点切，
// 但 parseTimeRange.startOfTodayMs() 用的是本地时区今日 0 点 → 与 overview 卡片口径错位
// （北京 UTC+8 时，今日的前 8 小时数据被错切到「UTC 昨日」桶，图表与卡片对不上）。
// 在 ts 上 +TZ_OFFSET_MS 再 /86400000 整除，最后再 -TZ_OFFSET_MS 还原回真实 ts，
// 即可让 GROUP BY 桶按「本地时区当日 0 点」对齐。中国不切 DST，启动时算一次足矣。
const TZ_OFFSET_MS = -new Date().getTimezoneOffset() * 60_000

// SQL 片段：把 ts（UTC ms）切到本地时区当日 0 点的 ts
const DAY_BUCKET_SQL = `((ts + ${TZ_OFFSET_MS}) / 86400000) * 86400000 - ${TZ_OFFSET_MS}`

const adminStats = new Hono()

adminStats.use('*', requireAdmin)
adminStats.route('/',legacy)
adminStats.route('/',performanceReports)

// 同 base 下 click_pv 取所有行动后缀的总和（一般同 base 只会出现一种行动后缀，安全求和）
adminStats.get('/buttons', (c) => {
  const { from, to, range } = parseTimeRange(c)

  const rows = buttonRows(from,to)

  // 剥离任何已识别的后缀；带前导下划线，避免类似 'overview' 误剥
  const SUFFIX_RE = /_(click|view|confirm|close|dismiss)$/
  const ACTION_RE = /_(click|confirm|close|dismiss)$/

  const byBase = new Map<
    string,
    { base: string; click_pv: number; click_uv: number; view_pv: number; view_uv: number }
  >()
  for (const r of rows) {
    const isAction = ACTION_RE.test(r.event)
    const base = r.event.replace(SUFFIX_RE, '')
    const slot = byBase.get(base) ?? {
      base, click_pv: 0, click_uv: 0, view_pv: 0, view_uv: 0,
    }
    if (isAction) { slot.click_pv += r.pv; slot.click_uv += r.uv }
    else { slot.view_pv = r.pv; slot.view_uv = r.uv }
    byBase.set(base, slot)
  }

  const buttons = [...byBase.values()].map((b) => ({
    ...b,
    ctr: b.view_pv > 0 ? b.click_pv / b.view_pv : null,
    ctr_uv: b.view_uv > 0 ? b.click_uv / b.view_uv : null,
  })).sort((a, b) => b.click_pv - a.click_pv)

  const browserCompat = getBrowserCompatStats(from, to)

  return c.json({
    range,
    from,
    to,
    buttons,
    browser_compat: browserCompat,
    raw: rows,
  })
})

// 折线图：8 个核心指标按天聚合，metric 可单选
const MetricSchema = z.enum([
  'pv', 'uv',
  'upload_uv', 'download_uv', 'upload_files',
  'decrypt_done', 'decrypt_fail',
  'transcode_done', 'transcode_fail',
])

adminStats.get('/timeseries', (c) => {
  const { from, to, range } = parseTimeRange(c)
  const metric = MetricSchema.safeParse(c.req.query('metric') ?? 'pv')
  if (!metric.success) return c.json({ error: 'invalid_metric' }, 400)

  let sql: string
  switch (metric.data) {
    case 'pv':
      sql = `SELECT ${DAY_BUCKET_SQL} AS day, COUNT(*) AS v
             FROM events WHERE ts >= ? AND ts <= ? AND event = 'pageview'
             GROUP BY day ORDER BY day`
      break
    case 'uv':
      sql = `SELECT ${DAY_BUCKET_SQL} AS day, COUNT(DISTINCT visitor_id) AS v
             FROM events WHERE ts >= ? AND ts <= ? AND event = 'pageview'
             GROUP BY day ORDER BY day`
      break
    case 'upload_uv':
      // 口径与 overview 卡片「上传过的人 UV」一致：含 drop/pick（v0.3 前）+ attempt/reject（v0.4.1+）
      sql = `SELECT ${DAY_BUCKET_SQL} AS day, COUNT(DISTINCT visitor_id) AS v
             FROM events WHERE ts >= ? AND ts <= ?
               AND event IN ('upload_drop','upload_pick','upload_attempt','upload_reject')
             GROUP BY day ORDER BY day`
      break
    case 'download_uv':
      sql = `SELECT ${DAY_BUCKET_SQL} AS day, COUNT(DISTINCT visitor_id) AS v
             FROM events WHERE ts >= ? AND ts <= ?
               AND event IN ('row_download_click','btn_download_all_click','btn_download_zip_click','download_done','download_fail')
             GROUP BY day ORDER BY day`
      break
    case 'upload_files':
      // 口径与 overview 卡片「上传文件总数」一致：upload_attempt + upload_reject
      sql = `SELECT ${DAY_BUCKET_SQL} AS day, COUNT(*) AS v
             FROM events WHERE ts >= ? AND ts <= ?
               AND event IN ('upload_attempt','upload_reject')
             GROUP BY day ORDER BY day`
      break
    case 'decrypt_done':
      sql = `SELECT ${DAY_BUCKET_SQL} AS day, COUNT(*) AS v
             FROM events WHERE ts >= ? AND ts <= ? AND event = 'decrypt_done'
             GROUP BY day ORDER BY day`
      break
    case 'decrypt_fail':
      sql = `SELECT ${DAY_BUCKET_SQL} AS day, COUNT(*) AS v
             FROM events WHERE ts >= ? AND ts <= ? AND event = 'decrypt_fail'
             GROUP BY day ORDER BY day`
      break
    case 'transcode_done':
      sql = `SELECT ${DAY_BUCKET_SQL} AS day, COUNT(*) AS v
             FROM events WHERE ts >= ? AND ts <= ? AND event = 'transcode_done'
             GROUP BY day ORDER BY day`
      break
    case 'transcode_fail':
      sql = `SELECT ${DAY_BUCKET_SQL} AS day, COUNT(*) AS v
             FROM events WHERE ts >= ? AND ts <= ? AND event = 'transcode_fail'
             GROUP BY day ORDER BY day`
      break
  }
  const rows = db.prepare(sql!).all(from, to) as { day: number; v: number }[]
  return c.json({ range, from, to, metric: metric.data, points: rows })
})

// 文件格式分布：按 file_ext 聚合解密总数 / 成功 / 失败
adminStats.get('/format-distribution', (c) => {
  const { from, to, range } = parseTimeRange(c)

  const totals = new Map<string, { ext: string; success: number; fail: number }>()
  for (const row of reportRows('formats', from, to)) {
    const current = totals.get(row.ext) ?? { ext: row.ext, success: 0, fail: 0 }
    current.success += row.success
    current.fail += row.fail
    totals.set(row.ext, current)
  }
  const rows = [...totals.values()].sort((a,b) => b.success + b.fail - a.success - a.fail)

  const result = rows.map((r) => ({
    ext: r.ext,
    success: r.success ?? 0,
    fail: r.fail ?? 0,
    total: (r.success ?? 0) + (r.fail ?? 0),
  }))

  return c.json({ range, from, to, rows: result })
})

// 访问设备环境：按 visitor_id 去重后再分桶
adminStats.get('/devices', (c) => {
  const { from, to, range } = parseTimeRange(c)

  const rows = db
    .prepare(
      `SELECT visitor_id, ua FROM events
        WHERE ts >= ? AND ts <= ?
          AND ua IS NOT NULL
        GROUP BY visitor_id`,
    )
    .all(from, to) as Array<{ visitor_id: string; ua: string }>

  const visitors = rows.map((r) => parseUA(r.ua))

  const browserMap = new Map<string, number>()
  const osMap = new Map<string, number>()
  const deviceMap = new Map<string, number>()
  const inc = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1)
  for (const v of visitors) {
    inc(browserMap, v.browser)
    inc(osMap, v.os)
    inc(deviceMap, v.device_type)
  }
  const sortDesc = (m: Map<string, number>) =>
    [...m.entries()].sort((a, b) => b[1] - a[1]).map(([name, n]) => ({ name, n }))

  return c.json({
    range,
    from,
    to,
    browsers: sortDesc(browserMap),
    os: sortDesc(osMap),
    device_types: sortDesc(deviceMap),
    visitors,
  })
})

export default adminStats

import { uploadStateCounts } from './stateCounts.js'
import type Database from 'better-sqlite3'
import { parseUA } from '../ua.js'
import { buildSteps, combinationsFromVisitors, DAY_BUCKET_SQL, DAY_MS, dayBucket } from './shared.js'
import {
  type DailyMetrics,
  type DailyVisitor,
} from './rollupWriter.js'
import type { BundleRequest, OverviewBundle, OverviewMetric, OverviewStats } from './types.js'

const METRIC_KEYS: OverviewMetric[] = [
  'pv', 'uv', 'upload_uv', 'download_uv',
  'upload_files', 'decrypt_done', 'decrypt_fail', 'transcode_fail',
]

function splitRange(from: number, to: number) {
  const startDay = dayBucket(from)
  const endDay = dayBucket(to)
  const fullStart = from <= startDay ? startDay : startDay + DAY_MS
  const fullEnd = to >= endDay + DAY_MS - 1 ? endDay + DAY_MS : endDay
  return fullEnd > fullStart
    ? { fullStart, fullEnd }
    : { fullStart: 0, fullEnd: 0 }
}

function boundaryFilter(
  request: BundleRequest,
  fullStart: number,
  fullEnd: number,
): { sql: string; params: number[] } {
  const ranges = fullEnd > fullStart
    ? [[request.from,fullStart-1],[fullEnd,request.to]].filter(([start,end]) => end >= start)
    : [[request.from,request.to]]
  if (!ranges.length) return { sql: '0', params: [] }
  const params = ranges.flat()
  const windows = ranges.map(() => 'ts BETWEEN ? AND ?').join(' OR ')
  if (request.maxEventId == null) return { sql: `(${windows})`, params }
  return { sql: `(${windows}) AND id <= ?`, params: [...params, request.maxEventId] }
}

function rawBoundaryMetrics(
  db: Database.Database,
  request: BundleRequest,
  fullStart: number,
  fullEnd: number,
): DailyMetrics[] {
  const filter = boundaryFilter(request, fullStart, fullEnd)
  return db.prepare(
    `SELECT ${DAY_BUCKET_SQL} AS day,
       SUM(event = 'pageview') AS pv,
       SUM(event = 'pageview' AND site_host = 'sleepno.cn') AS pv_sleepno_cn,
       SUM(event = 'pageview' AND site_host = 'shiyinmp3.com') AS pv_shiyinmp3_com,
       SUM(event = 'footer_hover_card_view') AS footer_hover_card_pv,
       SUM(event IN ('upload_attempt','upload_reject')) AS upload_files,
       COALESCE(SUM(CASE WHEN event IN ('upload_drop','upload_pick')
         THEN CAST(json_extract(props,'$.count') AS INTEGER) ELSE 0 END), 0) AS upload_files_legacy,
       SUM(event = 'upload_reject' AND COALESCE(json_extract(props,'$.reject_reason'),'') != 'LARGE_BATCH_DISMISSED') AS upload_reject,
       SUM(event = 'upload_reject' AND json_extract(props,'$.reject_reason') = 'LARGE_BATCH_DISMISSED') AS dismissed_files,
       SUM(event = 'decrypt_done') AS decrypt_done,
       SUM(event = 'decrypt_fail') AS decrypt_fail,
       SUM(event = 'transcode_done') AS transcode_done,
       SUM(event = 'transcode_fail') AS transcode_fail,
       SUM(event = 'transcode_done' AND json_extract(props,'$.source') IS NULL) AS raw_transcode_done,
       SUM(event = 'transcode_fail' AND json_extract(props,'$.source') IS NULL) AS raw_transcode_fail,
       SUM(event = 'decrypt_abandon') AS decrypt_abandon,
       SUM(event = 'transcode_abandon') AS transcode_abandon,
       SUM(event = 'upload_attempt' AND file_id IS NULL) AS legacy_files,
       SUM(event = 'download_done') AS download_done
     FROM events WHERE ${filter.sql} GROUP BY day`,
  ).all(...filter.params) as DailyMetrics[]
}

function rawBoundaryVisitors(
  db: Database.Database,
  request: BundleRequest,
  fullStart: number,
  fullEnd: number,
): DailyVisitor[] {
  const filter = boundaryFilter(request, fullStart, fullEnd)
  const params = [...filter.params, ...filter.params]
  const rows = db.prepare(
    `WITH activity AS (
       SELECT ${DAY_BUCKET_SQL} AS day, visitor_id,
         MAX(event = 'pageview') AS has_pageview,
         MAX(event = 'pageview' AND site_host = 'sleepno.cn') AS has_pageview_sleepno_cn,
         MAX(event = 'pageview' AND site_host = 'shiyinmp3.com') AS has_pageview_shiyinmp3_com,
         MAX(event = 'footer_hover_card_view') AS has_footer_hover_card_view,
         MAX(event IN ('upload_drop','upload_pick','upload_attempt','upload_reject')) AS has_upload,
         MAX(event = 'decrypt_done' OR
             (event = 'transcode_done' AND json_extract(props,'$.source') IS NULL)) AS has_convert,
         MAX(event IN ('row_download_click','btn_download_all_click','btn_download_zip_click',
                       'download_done','download_fail')) AS has_download
       FROM events WHERE ${filter.sql} GROUP BY day, visitor_id
     ), latest_ua AS (
       SELECT ${DAY_BUCKET_SQL} AS day, visitor_id, ts, ua,
         ROW_NUMBER() OVER (PARTITION BY ${DAY_BUCKET_SQL}, visitor_id ORDER BY ts DESC, id DESC) AS rn
       FROM events WHERE ${filter.sql} AND ua IS NOT NULL
     )
     SELECT a.*, COALESCE(l.ts, 0) AS last_ts, l.ua
       FROM activity a
       LEFT JOIN latest_ua l ON l.day = a.day AND l.visitor_id = a.visitor_id AND l.rn = 1`,
  ).all(...params) as Array<Omit<DailyVisitor, 'browser' | 'os' | 'device_type' | 'has_ua'> & { ua: string | null }>
  return rows.map((row) => {
    const device = parseUA(row.ua)
    return { ...row, ...device, has_ua: row.ua ? 1 : 0 }
  })
}

function mergeMetrics(target: DailyMetrics, source: DailyMetrics): void {
  for (const key of Object.keys(target) as Array<keyof DailyMetrics>) {
    if (key !== 'day') (target[key] as number) += source[key] as number
  }
}

function emptyMetrics(day: number): DailyMetrics {
  return {
    day, pv: 0, pv_sleepno_cn: 0, pv_shiyinmp3_com: 0,
    footer_hover_card_pv: 0,
    upload_files: 0, upload_files_legacy: 0, upload_reject: 0,
    dismissed_files: 0, decrypt_done: 0, decrypt_fail: 0, transcode_done: 0,
    transcode_fail: 0, raw_transcode_done: 0, raw_transcode_fail: 0,
    decrypt_abandon: 0, transcode_abandon: 0, legacy_files: 0, download_done: 0,
  }
}

function mergeVisitor(target: DailyVisitor, source: DailyVisitor): void {
  target.has_pageview = Math.max(target.has_pageview, source.has_pageview)
  target.has_pageview_sleepno_cn = Math.max(
    target.has_pageview_sleepno_cn,
    source.has_pageview_sleepno_cn,
  )
  target.has_pageview_shiyinmp3_com = Math.max(
    target.has_pageview_shiyinmp3_com,
    source.has_pageview_shiyinmp3_com,
  )
  target.has_footer_hover_card_view = Math.max(
    target.has_footer_hover_card_view,
    source.has_footer_hover_card_view,
  )
  target.has_upload = Math.max(target.has_upload, source.has_upload)
  target.has_convert = Math.max(target.has_convert, source.has_convert)
  target.has_download = Math.max(target.has_download, source.has_download)
  target.has_ua = Math.max(target.has_ua, source.has_ua)
  if (source.has_ua && source.last_ts >= target.last_ts) {
    target.last_ts = source.last_ts
    target.browser = source.browser
    target.os = source.os
    target.device_type = source.device_type
  }
}

function statsFrom(
  request: BundleRequest,
  totals: DailyMetrics,
  visitors: Map<string, DailyVisitor>,
  states: Record<string, number>,
): OverviewStats {
  let uv = 0; let uploadUv = 0; let downloadUv = 0; let footerHoverCardUv = 0
  for (const visitor of visitors.values()) {
    uv += visitor.has_pageview
    uploadUv += visitor.has_upload
    downloadUv += visitor.has_download
    footerHoverCardUv += visitor.has_footer_hover_card_view
  }
  const decryptTotal = totals.decrypt_done + totals.decrypt_fail
  const transcodeTotal = totals.transcode_done + totals.transcode_fail
  return {
    range: request.range, from: request.from, to: request.to,
    pv: totals.pv, uv, upload_uv: uploadUv, download_uv: downloadUv,
    footer_hover_card_pv: totals.footer_hover_card_pv,
    footer_hover_card_uv: footerHoverCardUv,
    upload_files: totals.upload_files, dismissed_files: totals.dismissed_files,
    confirmed_upload_files: totals.upload_files - totals.dismissed_files,
    upload_files_legacy: totals.upload_files_legacy,
    decrypt_done: totals.decrypt_done, decrypt_fail: totals.decrypt_fail,
    decrypt_success_rate: decryptTotal ? totals.decrypt_done / decryptTotal : null,
    transcode_done: totals.transcode_done, transcode_fail: totals.transcode_fail,
    transcode_success_rate: transcodeTotal ? totals.transcode_done / transcodeTotal : null,
    convert_done: totals.decrypt_done + totals.raw_transcode_done,
    raw_flac_transcode_done: totals.raw_transcode_done,
    raw_flac_transcode_fail: totals.raw_transcode_fail,
    upload_reject: totals.upload_reject,
    decrypt_abandon: totals.decrypt_abandon, transcode_abandon: totals.transcode_abandon,
    abandon_total: totals.decrypt_abandon + totals.transcode_abandon,
    pending_files: states.pending ?? 0, legacy_files: totals.legacy_files,
    success_files: states.success ?? 0, failed_files: states.failed ?? 0,
    abandoned_files: states.abandoned ?? 0,
  }
}

export function computeRollupBundle(
  db: Database.Database,
  request: BundleRequest,
  rollupLagMs: number,
): OverviewBundle {
  const started = performance.now()
  const queryStarted = performance.now()
  const span = splitRange(request.from, request.to)
  const rawBefore = db.prepare('SELECT raw_before FROM analytics_retention WHERE singleton=1').pluck().get() as number | undefined
  const fullStart = Math.max(span.fullStart, rawBefore ?? span.fullStart)
  const fullEnd = span.fullEnd
  const dayMetrics = new Map<number, DailyMetrics>()

  if (fullEnd > fullStart) {
    const metricRows = db.prepare(
      `SELECT * FROM overview_daily_metrics WHERE day >= ? AND day < ? ORDER BY day`,
    ).all(fullStart, fullEnd) as DailyMetrics[]
    for (const row of metricRows) dayMetrics.set(row.day, { ...row })

  }

  const boundaryStarted=performance.now()
  const boundaryMetrics = rawBoundaryMetrics(db, request, fullStart, fullEnd)
  for (const row of boundaryMetrics) {
    const current = dayMetrics.get(row.day) ?? emptyMetrics(row.day)
    mergeMetrics(current, row)
    dayMetrics.set(row.day, current)
  }


  const boundaryMetricMs=performance.now()-boundaryStarted
  const visitorStarted=performance.now()
  const visitorsByDay = new Map<number, {
    uv: number
    uv_sleepno_cn: number
    uv_shiyinmp3_com: number
    upload_uv: number
    download_uv: number
  }>()
  const visitors = new Map<string, DailyVisitor>()
  let visitorDays = 0
  function countVisitor(visitor: DailyVisitor) {
    visitorDays++
    const previous = visitors.get(visitor.visitor_id)
    if (previous) mergeVisitor(previous, visitor)
    else visitors.set(visitor.visitor_id, { ...visitor })
    const slot = visitorsByDay.get(visitor.day) ?? {
      uv: 0, uv_sleepno_cn: 0, uv_shiyinmp3_com: 0, upload_uv: 0, download_uv: 0,
    }
    slot.uv += visitor.has_pageview
    slot.uv_sleepno_cn += visitor.has_pageview_sleepno_cn
    slot.uv_shiyinmp3_com += visitor.has_pageview_shiyinmp3_com
    slot.upload_uv += visitor.has_upload
    slot.download_uv += visitor.has_download
    visitorsByDay.set(visitor.day, slot)
  }
  if (fullEnd > fullStart) {
    const fullDays = db.prepare('SELECT * FROM overview_daily_visitors WHERE day >= ? AND day < ?')
    for (const row of fullDays.iterate(fullStart, fullEnd)) countVisitor(row as DailyVisitor)
  }
  for (const row of rawBoundaryVisitors(db, request, fullStart, fullEnd)) countVisitor(row)

  const totals = emptyMetrics(0)
  for (const row of dayMetrics.values()) mergeMetrics(totals, row)
  const visitorMs=performance.now()-visitorStarted
  const stateStarted=performance.now()
  const states = uploadStateCounts(db,request.from,request.to,fullStart,request.maxEventId==null?fullEnd:0)
  const stateMs=performance.now()-stateStarted
  const queryMs = performance.now() - queryStarted
  const overview = statsFrom(request, totals, visitors, states)

  let convertUv = 0
  for (const visitor of visitors.values()) convertUv += visitor.has_convert
  const funnel = {
    range: request.range, from: request.from, to: request.to,
    user: { steps: buildSteps([
      { name: '访问', n: overview.uv }, { name: '上传', n: overview.upload_uv },
      { name: '转换成功', n: convertUv }, { name: '下载', n: overview.download_uv },
    ]) },
    file: { steps: buildSteps([
      { name: '上传总数', n: overview.upload_files },
      { name: '确认上传', n: overview.confirmed_upload_files },
      { name: '转换成功', n: overview.convert_done },
      { name: '下载', n: totals.download_done },
    ]) },
  }

  const days = [...new Set([...dayMetrics.keys(), ...visitorsByDay.keys()])].sort((a, b) => a - b)
  const timeseries = Object.fromEntries(METRIC_KEYS.map((metric) => [
    metric,
    days.map((day) => {
      const metricRow = dayMetrics.get(day) ?? emptyMetrics(day)
      const visitorRow = visitorsByDay.get(day) ?? {
        uv: 0, uv_sleepno_cn: 0, uv_shiyinmp3_com: 0, upload_uv: 0, download_uv: 0,
      }
      const value = metric === 'uv' || metric === 'upload_uv' || metric === 'download_uv'
        ? visitorRow[metric]
        : metricRow[metric]
      return { day, v: value }
    }),
  ])) as OverviewBundle['timeseries']
  const traffic = {
    overall: { pv: timeseries.pv, uv: timeseries.uv },
    sites: {
      'sleepno.cn': {
        pv: days.map((day) => ({ day, v: (dayMetrics.get(day) ?? emptyMetrics(day)).pv_sleepno_cn })),
        uv: days.map((day) => ({ day, v: visitorsByDay.get(day)?.uv_sleepno_cn ?? 0 })),
      },
      'shiyinmp3.com': {
        pv: days.map((day) => ({ day, v: (dayMetrics.get(day) ?? emptyMetrics(day)).pv_shiyinmp3_com })),
        uv: days.map((day) => ({ day, v: visitorsByDay.get(day)?.uv_shiyinmp3_com ?? 0 })),
      },
    },
  }

  const deviceStarted = performance.now()
  const combinations = combinationsFromVisitors(
    [...visitors.values()].filter((visitor) => visitor.has_ua),
  )
  const deviceMs = performance.now() - deviceStarted
  console.log(JSON.stringify({
    type: 'overview_bundle_compute', source: 'rollup', range: request.range,
    boundary_days: boundaryMetrics.length, visitor_days: visitorDays,
    query_ms: Math.round(queryMs), boundary_metrics_ms:Math.round(boundaryMetricMs), visitors_ms:Math.round(visitorMs), file_states_ms:Math.round(stateMs), devices_ms: Math.round(deviceMs),
    total_ms: Math.round(performance.now() - started), rollup_lag_ms: rollupLagMs,
  }))
  return {
    range: request.range, from: request.from, to: request.to,
    generated_at: Date.now(), data_source: 'rollup', rollup_lag_ms: rollupLagMs,
    overview, funnel, timeseries, traffic,
    devices: { combinations },
  }
}

import { useRawRows } from './readMode.js'
import { success, duration } from './perfDistributionSchema.js'
import db from '../../db.js'
import { DAY, bucket } from './queries.js'

type Frequency = [duration: number, count: number]
type Distribution = {
  decrypt: Frequency[]
  transcode: Frequency[]
  files: Frequency[]
  cross: [fileId: string, duration: number][]
}


function collect(from: number, to: number): Distribution {
  db.exec('DROP TABLE IF EXISTS temp.perf_distribution_samples')
  db.prepare(`CREATE TEMP TABLE perf_distribution_samples AS
    SELECT event,file_id,${duration} AS ms FROM events WHERE ts BETWEEN ? AND ? AND ${success}`).run(from, to)
  const stages = db.prepare(`SELECT ms,count(*) FROM temp.perf_distribution_samples
    WHERE event=? AND ms IS NOT NULL GROUP BY ms`).raw()
  const decrypt = stages.all('decrypt_done') as Frequency[]
  const transcode = stages.all('transcode_done') as Frequency[]
  // A file can span days or a custom range boundary. Preserve its ID and subtotal
  // only when another successful event exists outside this segment.
  const files = new Map<number, number>()
  const cross: Distribution['cross'] = []
  const rows = db.prepare(`WITH totals AS (
    SELECT file_id,sum(ms) AS ms FROM temp.perf_distribution_samples WHERE file_id IS NOT NULL GROUP BY file_id
  ) SELECT file_id,ms,EXISTS(SELECT 1 FROM events e WHERE e.file_id=totals.file_id
    AND ${success} AND (e.ts<? OR e.ts>?)) AS crosses FROM totals WHERE ms IS NOT NULL`).iterate(from, to)
  for (const row of rows as Iterable<{ file_id: string; ms: number; crosses: number }>) {
    if (row.crosses) cross.push([row.file_id, row.ms])
    else if (row.ms > 0) files.set(row.ms, (files.get(row.ms) ?? 0) + 1)
  }
  db.exec('DROP TABLE temp.perf_distribution_samples')
  return { decrypt, transcode, files: [...files], cross }
}

export function buildPerfDay(day: number) {
  db.prepare('INSERT OR IGNORE INTO report_perf_days(day) VALUES (?)').run(day)
  const result = db.transaction(() => {
    const row = db.prepare('SELECT revision,payload IS NOT NULL AS ready FROM report_perf_days WHERE day=?').get(day) as { revision: number; ready: number }
    if (row.ready) return null
    return { revision: row.revision, payload: JSON.stringify(collect(day, day + DAY - 1)) }
  })()
  if (result) db.prepare('UPDATE report_perf_days SET payload=? WHERE day=? AND revision=?').run(result.payload, day, result.revision)
}

export function nextPerfDay(now = Date.now()) {
  const today = bucket(now)
  const oldest = db.prepare('SELECT min(ts) FROM events').pluck().get() as number | null
  if (oldest === null) return
  const cutoff = db.prepare('SELECT raw_before FROM analytics_retention WHERE singleton=1').pluck().get() as number | undefined
  const start = Math.max(bucket(oldest), cutoff ?? bucket(oldest))
  const ready = new Set(db.prepare('SELECT day FROM report_perf_days WHERE payload IS NOT NULL').pluck().all() as number[])
  for (let day = today - DAY; day >= start; day -= DAY) if (!ready.has(day)) return day
}

function quantiles(histogram: Map<number, number>) {
  const count = [...histogram.values()].reduce((sum, n) => sum + n, 0)
  if (!count) return { p50: null, p95: null }
  const median = Math.floor((count - 1) * 0.5), slow = Math.floor((count - 1) * 0.95)
  let cumulative = 0, p50: number | null = null
  for (const [ms, n] of [...histogram].sort((a, b) => a[0] - b[0])) {
    cumulative += n
    if (p50 === null && cumulative > median) p50 = ms
    if (cumulative > slow) return { p50, p95: ms }
  }
  throw new Error('Invalid performance frequency')
}

export function readPerfDistributions(from: number, to: number) {
  return db.transaction(() => {
    const oldest = db.prepare('SELECT min(ts) FROM events').pluck().get() as number | null
    if (oldest === null || oldest > to) {
      const empty = { p50: null, p95: null }
      return { decrypt: empty, transcode: empty, files: empty }
    }
    const start = Math.max(from, oldest)
    const first = bucket(start - 1) + DAY, end = Math.min(bucket(to + 1), bucket(Date.now()))
    const rawBefore = db.prepare('SELECT raw_before FROM analytics_retention WHERE singleton=1').pluck().get() as number | undefined
    const completeStart = Math.max(first, rawBefore ?? first)
    const expected = useRawRows('performance') ? 0 : Math.max(0, (end - completeStart) / DAY)
    if (expected) {
      const ready = db.prepare('SELECT count(*) FROM report_perf_days WHERE day>=? AND day<? AND payload IS NOT NULL').pluck().get(completeStart, end)
      if (ready !== expected) return null
    }
    const hist = [new Map<number, number>(), new Map<number, number>(), new Map<number, number>()]
    const cross = new Map<string, number>()
    const merge = (distribution: Distribution) => {
      for (const [i, rows] of [distribution.decrypt, distribution.transcode, distribution.files].entries()) {
        for (const [ms, n] of rows) hist[i].set(ms, (hist[i].get(ms) ?? 0) + n)
      }
      for (const [id, ms] of distribution.cross) cross.set(id, (cross.get(id) ?? 0) + ms)
    }
    if (start <= to) {
      if (!expected) merge(collect(start, to))
      else {
        if (start < completeStart) merge(collect(start, completeStart - 1))
        for (const payload of db.prepare('SELECT payload FROM report_perf_days WHERE day>=? AND day<? ORDER BY day').pluck().iterate(completeStart, end)) {
          merge(JSON.parse(payload as string) as Distribution)
        }
        if (end <= to) merge(collect(end, to))
      }
    }
    for (const ms of cross.values()) if (ms > 0) hist[2].set(ms, (hist[2].get(ms) ?? 0) + 1)
    return { decrypt: quantiles(hist[0]), transcode: quantiles(hist[1]), files: quantiles(hist[2]) }
  })()
}

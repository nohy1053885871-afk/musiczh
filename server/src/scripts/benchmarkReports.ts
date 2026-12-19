// 独立临时库。本脚本忽略已有 DB_PATH，适用于复测报表变更。
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Hono } from 'hono'
import { randomBytes } from 'node:crypto'

const perDay = Number(process.argv[2] ?? 3000)
if (!Number.isSafeInteger(perDay) || perDay < 8) throw new Error('每天的样本数至少为 8')
const dir = mkdtempSync(join(tmpdir(), 'musiczh-report-bench-'))
process.env.DB_PATH = join(dir, 'analytics.db')
process.env.JWT_SECRET = randomBytes(32).toString('hex')
const { default: db } = await import('../db.js')
const { buildDay } = await import('../lib/reports/buildDays.js')
const { buildVisitorDay } = await import('../lib/reports/visitorFacts.js')
const { buildListDay } = await import('../lib/reports/listCounts.js')
const { processRollupBatch } = await import('../lib/overview/rollupWriter.js')
const { stopOverviewWorker } = await import('../lib/overview/client.js')
const { default: adminOverview } = await import('../routes/adminOverview.js')
const { buildPerfDay } = await import('../lib/reports/perfDistributions.js')
const { buildActivity } = await import('../lib/reports/activity.js')
const { DAY, bucket } = await import('../lib/reports/queries.js')
const { reports } = await import('../lib/reports/routes.js')
const { reportGateway, closeIdleReportReader } = await import('../lib/reports/gateway.js')
const { signAdminToken } = await import('../middleware/auth.js')

try {
  const end = bucket(Date.now())
  const start = end - 365 * DAY
  const names = ['upload_attempt', 'decrypt_done', 'pageview', 'guide_view', 'guide_click', 'transcode_done',
    'upload_reject', 'decrypt_fail', 'download_done', 'download_fail', 'transcode_fail', 'decrypt_abandon']
  const add = db.prepare('INSERT INTO events(ts,event,visitor_id,session_id,props,ua) VALUES(?,?,?,?,?,?)')
  const fail = db.prepare('INSERT INTO failures(ts,visitor_id,stage,error_code,file_ext,file_name) VALUES(?,?,?,?,?,?)')
  const seed = db.transaction((day: number, limit: number) => {
    for (let i = 0; i < limit; i++) {
      const file = Math.floor(i / names.length), name = names[i % names.length]
      const visitor = file % 12 === 0 ? 'repeat-' + file % 50 : 'v' + day + '-' + file % 400
      const session = 'session-' + (file % 12 === 0 ? 'shared' : day) + '-' + file % 450
      const event = name.startsWith('guide_') ? 'guide_' + Math.floor(file / 400) % 16 + '_' + name.slice(6) : name
      const ts = start + day * DAY + Math.floor(i * DAY / perDay)
      const ext = file % 2 ? 'kgm' : 'ncm'
      const props = {
        file_id: 'f' + day + '-' + file, file_name: 'audio-' + file, file_ext: ext, source: 'qmc',
        file_size: 1048576, decrypt_ms: (file * 13 + day) % 2400 + 1, transcode_ms: (file * 71 + day * 17) % 24000 + 1,
        download_kind: 'single', reject_reason: 'FORMAT_UNSUPPORTED'
      }
      add.run(ts, event, visitor, session, JSON.stringify(props), file % 2 ? 'Mozilla/5.0 Chrome/120.0' : 'Mozilla/5.0 Safari/605.1')
      if (name === 'decrypt_fail' && file % 4 === 0) fail.run(ts, visitor, 'decrypt', 'INVALID_HEADER', ext, props.file_name)
    }
  })
  for (let day = 0; day <= 365; day++) {
    seed(day, day === 365 ? Math.floor((Date.now() - end) / DAY * perDay) : perDay)
    while (processRollupBatch(db, { allowBuilding: true, batchSize: 10000 }).processed > 0) { }
    if (day % 50 === 0) console.log('seed + overview', day)
  }
  db.prepare("UPDATE overview_rollup_state SET status='ready' WHERE singleton=1").run()
  for (let day = start; day < end; day += DAY) {
    buildDay(day); buildActivity(day); buildPerfDay(day); buildVisitorDay(day); buildListDay(day)
    if (Math.round((day - start) / DAY) % 50 === 0) console.log('daily facts', Math.round((day - start) / DAY))
  }
  const token = await signAdminToken({ uid: 1, username: 'benchmark' })
  console.log({ events: perDay * 365, database_bytes: statSync(db.name).size })
  for (const [path, days] of [['stats/perf', 365], ['stats/perf-timeseries', 365], ['stats/format-distribution', 365], ['uploads/by-format', 30]] as const) {
    const url = `http://local/api/admin/${path}?from=${end - days * DAY + 1}&to=${end}`
    const samples: number[] = []
    for (let i = 0; i < 30; i++) {
      const started = performance.now()
      const response = await reports.request(url, { headers: { cookie: 'admin_token=' + token } })
      if (!response.ok) throw new Error(`${path} HTTP ${response.status}`)
      const data = await response.json() as { percentiles_ready?: boolean }
      if (path === 'stats/perf' && !data.percentiles_ready) throw new Error('Missing historical percentiles')
      samples.push(performance.now() - started)
    }
    samples.sort((a, b) => a - b)
    console.log({
      path, days, samples: samples.length, cache: 'SQLite warm; no HTTP cache',
      p50_ms: samples[14], p95_ms: samples[28], max_ms: samples[29]
    })
  }
  const app = new Hono().route('/api/admin/stats', adminOverview).route('/api/admin', reportGateway)
  const profiles: Record<string, string[]> = {
    'overview-page': ['stats/overview-bundle?refresh=1'],
    'performance-page': ['stats/perf', 'stats/perf-timeseries'],
    'visitors-page': ['visitors?page=1&size=10'],
    'buttons-page': ['stats/buttons'],
    'uploads-page': ['uploads?page=1&size=10&include_aggregates=0', 'uploads/timeseries', 'uploads/by-format'],
    'successes-page': ['successes?page=1&size=10'],
    'failures-page': ['failures?page=1&size=10'],
    'downloads-page': ['downloads?page=1&size=10&include_aggregates=0'],
    'formats-page': ['stats/format-distribution'],
  }
  async function requestReport(path: string, range: string) {
    let refresh = true
    for (let poll = 0; poll < 120; poll++) {
      const response = await app.request('http://local/api/admin/' + path + (path.includes('?') ? '&' : '?') + 'range=' + range, {
        headers: { cookie: 'admin_token=' + token, prefer: 'respond-async', ...(refresh ? { 'cache-control': 'no-cache' } : {}) },
      })
      refresh = false
      if (response.status === 202) { await new Promise(resolve => setTimeout(resolve, 1000)); continue }
      if (!response.ok) throw new Error(path + ' status=' + response.status)
      const data = await response.json() as { percentiles_ready?: boolean }
      if (path === 'stats/perf' && !data.percentiles_ready) throw new Error('Missing historical percentiles')
      return
    }
    throw new Error(path + ' exceeded benchmark budget')
  }
  try {
    for (const [page, paths] of Object.entries(profiles)) {
      for (const range of ['today', '7d', '30d', '90d', '365d']) {
        const samples: number[] = []
        const repetitions = range === '365d' ? 30 : 3
        for (let i = 0; i < repetitions; i++) {
          const started = performance.now()
          await Promise.all(paths.map(path => requestReport(path, range)))
          samples.push(performance.now() - started)
        }
        samples.sort((a, b) => a - b)
        console.log(JSON.stringify({
          page, range, samples: samples.length, p50_ms: samples[Math.floor((samples.length - 1) * 0.5)],
          p95_ms: samples[Math.ceil(samples.length * 0.95) - 1], max_ms: samples[samples.length - 1]
        }))
      }
    }
  } finally { closeIdleReportReader(); await stopOverviewWorker() }

} finally {
  db.close()
  rmSync(dir, { recursive: true, force: true })
}

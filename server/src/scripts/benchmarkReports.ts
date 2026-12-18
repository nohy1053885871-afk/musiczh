// 独立临时库。本脚本忽略已有 DB_PATH，适用于复测报表变更。
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomBytes } from 'node:crypto'

const perDay = Number(process.argv[2] ?? 3000)
if (!Number.isSafeInteger(perDay) || perDay < 8) throw new Error('每天的样本数至少为 8')
const dir = mkdtempSync(join(tmpdir(), 'musiczh-report-bench-'))
process.env.DB_PATH = join(dir, 'analytics.db')
process.env.JWT_SECRET = randomBytes(32).toString('hex')
const { default: db } = await import('../db.js')
const { buildDay } = await import('../lib/reports/buildDays.js')
const { buildActivity } = await import('../lib/reports/activity.js')
const { DAY, bucket } = await import('../lib/reports/queries.js')
const { reports } = await import('../lib/reports/routes.js')
const { signAdminToken } = await import('../middleware/auth.js')

try {
  const end = bucket(Date.now())
  const start = end - 365 * DAY
  const names = ['upload_attempt', 'decrypt_done', 'pageview', 'guide_view',
    'guide_click', 'transcode_done', 'upload_reject', 'decrypt_fail']
  const add = db.prepare('INSERT INTO events(ts,event,visitor_id,session_id,props) VALUES(?,?,?,?,?)')
  const seed = db.transaction((day: number) => {
    for (let i = 0; i < perDay; i++) {
      const file = Math.floor(i / names.length)
      const props = {
        file_id: `f${day}-${file}`, file_ext: file % 2 ? 'kgm' : 'ncm',
        source: 'qmc', file_size: 1048576, decrypt_ms: 20, transcode_ms: 60
      }
      add.run(start + day * DAY + Math.floor(i * DAY / perDay), names[i % names.length],
        'visitor-' + (file % 150), 'session-' + (file % 300), JSON.stringify(props))
    }
  })
  for (let day = 0; day < 365; day++) seed(day)
  for (let day = start; day < end; day += DAY) {
    buildDay(day)
    buildActivity(day)
  }
  const token = await signAdminToken({ uid: 1, username: 'benchmark' })
  console.log({ events: perDay * 365, database_bytes: statSync(db.name).size })
  for (const [path, days] of [['stats/perf-timeseries', 365], ['stats/format-distribution', 365], ['uploads/by-format', 30]] as const) {
    const url = `http://local/api/admin/${path}?from=${end - days * DAY + 1}&to=${end}`
    const samples: number[] = []
    for (let i = 0; i < 30; i++) {
      const started = performance.now()
      const response = await reports.request(url, { headers: { cookie: 'admin_token=' + token } })
      if (!response.ok) throw new Error(`${path} HTTP ${response.status}`)
      await response.text()
      samples.push(performance.now() - started)
    }
    samples.sort((a, b) => a - b)
    console.log({
      path, days, samples: samples.length, cache: 'SQLite warm; no HTTP cache',
      p50_ms: samples[14], p95_ms: samples[28], max_ms: samples[29]
    })
  }
} finally {
  db.close()
  rmSync(dir, { recursive: true, force: true })
}

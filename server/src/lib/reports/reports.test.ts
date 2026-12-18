import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const dir = mkdtempSync(join(tmpdir(), 'musiczh-reports-'))
process.env.DB_PATH = join(dir, 'fixture.db')
process.env.JWT_SECRET = 'local-test-secret-for-report-parity-2026'
const { default: db } = await import('../../db.js')
const { reports } = await import('./routes.js')
const { buildDay } = await import('./buildDays.js')
const { buildActivity } = await import('./activity.js')
const { DAY, bucket } = await import('./queries.js')
const { signAdminToken } = await import('../../middleware/auth.js')
const token = await signAdminToken({ uid: 1, username: 'test' })
after(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })
const day = bucket(Date.now()) - 4 * DAY
const add = db.prepare('INSERT INTO events(ts,event,visitor_id,session_id,props) VALUES(?,?,?,?,?)')
const props = JSON.stringify({ file_id: 'f', file_ext: 'ncm', file_size: 1048576, decrypt_ms: 20, transcode_ms: 60 })
for (const [i, event] of ['upload_attempt', 'upload_attempt', 'pageview', 'help_view', 'decrypt_fail',
  'decrypt_done', 'transcode_done', 'help_click', 'help_view', 'upload_reject'].entries()) {
  add.run(day + (i < 5 ? 0 : DAY) + i, event, 'visitor', 'session', props)
}
async function read(path: string, from = day, to = day + 2 * DAY - 1) {
  const url = new URL('http://local/api/admin/' + path)
  url.searchParams.set('from', String(from)); url.searchParams.set('to', String(to))
  const response = await reports.request(url.href, { headers: { cookie: 'admin_token=' + token } })
  assert.equal(response.status, 200, path)
  return response.json() as Promise<any>
}
const paths = ['stats/perf-timeseries', 'stats/format-distribution', 'uploads/timeseries', 'uploads/by-format', 'stats/buttons', 'visitors']
test('full days and partial boundaries agree with raw data across restartable materialization', async () => {
  const bounds = [[day, day + 2 * DAY - 1], [day + 1, day + 2 * DAY - 1], [day, day + DAY + 8], [day + DAY, day + DAY]]
  const snapshot = async () => Promise.all(bounds.flatMap(([from, to]) => paths.map(path => read(path, from, to))))
  const expected = await snapshot()
  for (const start of [day, day + DAY]) { buildDay(start); buildActivity(start) }
  assert.deepEqual(await snapshot(), expected)
  assert.equal((await read('visitors')).rows[0].sessions, 1)
  const ncm = (await read('uploads/by-format')).points[0].per_ext.ncm
  assert.deepEqual(ncm, { total: 2, success: 2, fail: 2 })
  assert.equal((await read('stats/perf')).per_file.convert_e2e_p95_ms, 80)
})
test('late results and retention invalidate the original upload day', async () => {
  db.prepare("DELETE FROM events WHERE event IN ('decrypt_done','transcode_done')").run()
  assert.equal((await read('uploads/by-format')).points[0].per_ext.ncm.success, 0)
  buildDay(day)
  add.run(day + 2 * DAY, 'decrypt_done', 'visitor', 'session', props)
  assert.equal((await read('uploads/by-format')).points[0].per_ext.ncm.success, 2)
  db.prepare('DELETE FROM events WHERE ts < ?').run(day + DAY)
  assert.equal((await read('visitors')).rows[0].events, 3)
})

test('per-report rollback keeps the result and scope of the authenticated endpoint', async () => {
  const expected = await read('stats/buttons')
  process.env.REPORT_RAW_REPORTS = 'buttons'
  try { assert.deepEqual(await read('stats/buttons'), expected) }
  finally { delete process.env.REPORT_RAW_REPORTS }
})

test('report gateway authenticates before dispatch and serves existing list contracts from a child', async () => {
  const { Hono } = await import('hono')
  const { reportGateway, closeIdleReportReader } = await import('./gateway.js')
  const app = new Hono().route('/api/admin', reportGateway)
  const url = 'http://local/api/admin/visitors?from=' + day + '&to=' + (day + 2 * DAY - 1)
  try {
    assert.equal((await app.request(url)).status, 401)
    const request = () => app.request(url, { headers: { cookie: 'admin_token=' + token } })
    const [first, second] = await Promise.all([request(), request()])
    assert.equal(first.status, 200)
    assert.deepEqual(await first.json(), await second.json())
    assert.equal((await app.request(url)).status, 401)
  } finally { closeIdleReportReader() }
})

test('a slow child returns 202, coalesces polls and bounds the waiting queue', async () => {
  const { Hono } = await import('hono')
  const { reportGateway, closeIdleReportReader } = await import('./gateway.js')
  const app = new Hono().route('/api/admin', reportGateway)
  const delay = join(dir, 'slow-ipc.cjs')
  // 仅为此测试的独立子进程延迟第一条 IPC 响应，覆盖代理截止前的轮询协议。
  writeFileSync(delay, `if (process.send) { const send = process.send.bind(process)
    process.send = (...args) => { process.send = send; send({ 'watch:import': [] }); setTimeout(() => send(...args),1500); return true } }`)
  const previous = process.env.NODE_OPTIONS
  process.env.NODE_OPTIONS = '--require=' + delay
  const request = (n: number) => app.request('http://local/api/admin/uploads?range=today&page=' + n,
    { headers: { cookie: 'admin_token=' + token, prefer: 'respond-async' } })
  try {
    const responses = await Promise.all(Array.from({ length: 10 }, (_, i) => request(i + 1)))
    assert.equal(responses[0].status, 202)
    assert.equal(responses[0].headers.get('Retry-After'), '1')
    assert.ok(responses.some(response => response.status === 503))
    let polled = await request(1)
    while (polled.status === 202) polled = await request(1)
    assert.equal(polled.status, 200)
    // 等待已接收的八项排队作业交付，再释放测试子进程。
    for (let i = 2; i <= 9; i++) assert.equal((await request(i)).status, 200)
  } finally {
    if (previous === undefined) delete process.env.NODE_OPTIONS
    else process.env.NODE_OPTIONS = previous
    closeIdleReportReader()
  }
})

test('success and failure lists honor the dashboard preset and preserve open-ended queries', async () => {
  db.prepare('INSERT INTO failures(ts,visitor_id,stage,error_code) VALUES(?,?,?,?)')
    .run(day, 'visitor', 'decrypt', 'sample')
  for (const path of ['successes', 'failures']) {
    const list = async (params: string) => {
      const response = await reports.request('http://local/api/admin/' + path + '?' + params,
        { headers: { cookie: 'admin_token=' + token } })
      return response.json() as Promise<{ total: number }>
    }
    assert.equal((await list('range=today')).total, 0)
    assert.ok((await list('from=' + day)).total > 0)
  }
})

test('retention expires derived identifiers even while automatic backfill is paused', async () => {
  const { fork } = await import('node:child_process')
  const fresh = Date.now()
  add.run(fresh, 'guide_view', 'current-visitor', 'today-session', props)
  const purge = fork(new URL('../../scripts/expireEvents.ts', import.meta.url), [], {
    env: { ...process.env, RETENTION_DAYS: '1', REPORT_MAINTENANCE: 'paused' },
    execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  })
  const code = await new Promise(resolve => purge.once('exit', resolve))
  assert.equal(code, 0)
  assert.equal(db.prepare('SELECT count(*) FROM events').pluck().get(), 1)
  for (const table of ['report_sessions', 'report_buttons', 'report_days', 'report_activity_days']) {
    assert.equal(db.prepare(`SELECT count(*) FROM ${table}`).pluck().get(), 0, table)
  }
  const result = await read('visitors', day, fresh)
  assert.equal(result.total, 1)
  assert.equal(result.rows[0].visitor_id, 'current-visitor')
})

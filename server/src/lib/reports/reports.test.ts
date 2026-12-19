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
const { buildVisitorDay } = await import('./visitorFacts.js')
const { buildListDay } = await import('./listCounts.js')
const { buildPerfDay } = await import('./perfDistributions.js')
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
const paths = ['stats/perf-timeseries', 'stats/format-distribution', 'uploads/timeseries', 'uploads/by-format', 'stats/buttons', 'visitors','uploads','uploads?status=success','uploads?status=failed','uploads?ext=ncm','successes','successes?stage=decrypt','downloads','failures']
test('full days and partial boundaries agree with raw data across restartable materialization', async () => {
  const bounds = [[day, day + 2 * DAY - 1], [day + 1, day + 2 * DAY - 1], [day, day + DAY + 8], [day + DAY, day + DAY]]
  const snapshot = async () => Promise.all(bounds.flatMap(([from, to]) => paths.map(path => read(path, from, to))))
  const expected = await snapshot()
  for (const start of [day, day + DAY]) { buildDay(start); buildActivity(start); buildPerfDay(start); buildVisitorDay(start); buildListDay(start) }
  assert.deepEqual(await snapshot(), expected)
  assert.equal((await read('visitors')).rows[0].sessions, 1)
  const ncm = (await read('uploads/by-format')).points[0].per_ext.ncm
  assert.deepEqual(ncm, { total: 2, success: 2, fail: 2 })
  assert.equal((await read('stats/perf')).per_file.convert_e2e_p95_ms, 80)
})
test('visitor daily facets and exact list counts preserve cross-day, filtered and late events',async()=>{
  const related=JSON.stringify({file_id:'f',file_ext:'ncm',download_kind:'single'})
  add.run(day+DAY+100,'download_done','second-visitor','session2',related)
  add.run(day+20,'pageview','second-visitor','session2',JSON.stringify({referrer:'https://example.com'}))
  const compat=JSON.stringify({browser_family:'chromium',detected_version:'88',required_version:'89'})
  add.run(day+10,'dialog_browser_compat_view','second-visitor','session2',compat)
  add.run(day+DAY+11,'dialog_browser_compat_view','second-visitor','session2',compat)
  add.run(day+DAY+12,'dialog_browser_compat_confirm','second-visitor','session2',compat)
  db.prepare('INSERT INTO failures(ts,visitor_id,stage,error_code,file_ext) VALUES(?,?,?,?,?)').run(day+DAY+54,'second-visitor','decrypt','INVALID_HEADER','ncm')
  const pages=['stats/buttons','visitors','visitors?q=second','visitors?browser=其他','downloads','downloads?kind=single','failures','failures?code=INVALID_HEADER','uploads?status=success','successes?ext=ncm']
  const raw=await Promise.all(pages.map(path=>read(path)))
  for(const start of [day,day+DAY]) {buildActivity(start);buildVisitorDay(start);buildListDay(start)}
  assert.deepEqual(await Promise.all(pages.map(path=>read(path))),raw)
  const compatStats=(await read('stats/buttons')).browser_compat[0]
  assert.equal(compatStats.view_pv,2);assert.equal(compatStats.view_uv,1)
  process.env.REPORT_RAW_REPORTS='lists,visitors'
  try{assert.deepEqual(await Promise.all(pages.map(path=>read(path))),raw)}
  finally{delete process.env.REPORT_RAW_REPORTS}
  // Future success invalidation updates earlier upload-day count.
  db.prepare("DELETE FROM events WHERE event='decrypt_done'").run()
  db.prepare("DELETE FROM events WHERE event='transcode_done'").run()
  assert.equal((await read('uploads?status=success')).total,0)
  buildListDay(day);buildListDay(day+DAY)
  assert.equal((await read('uploads?status=success')).total,0)
  add.run(day+DAY+10,'decrypt_done','visitor','session',props)
  add.run(day+DAY+11,'transcode_done','visitor','session',props)
  assert.equal((await read('uploads?status=success')).total,2)
  db.prepare("DELETE FROM events WHERE visitor_id='second-visitor'").run()
  db.prepare("DELETE FROM failures WHERE visitor_id='second-visitor'").run()
  for(const start of [day,day+DAY]) {buildDay(start);buildActivity(start);buildVisitorDay(start);buildPerfDay(start);buildListDay(start)}
})

test('performance distribution matches exact ranks across full and partial days', async () => {
  const insert = (ts: number, event: string, file_id: string | undefined, ms: number) => add.run(
    ts,event,'visitor','session',JSON.stringify({file_id,file_size:1048576,[event==='decrypt_done'?'decrypt_ms':'transcode_ms']:ms}),
  )
  insert(day+DAY-1,'decrypt_done','cross',40)
  insert(day+DAY,'transcode_done','cross',90)
  insert(day+DAY+50,'decrypt_done',undefined,10)
  insert(day+DAY+60,'decrypt_done','cross',-3)
  const pending=await read('stats/perf')
  assert.equal(pending.percentiles_ready,false)
  assert.ok(pending.per_file.decrypt_n>0)
  assert.equal(pending.per_file.convert_e2e_p95_ms,null)
  buildDay(day);buildDay(day+DAY);buildPerfDay(day);buildPerfDay(day+DAY)
  const raw=db.prepare(`SELECT event,file_id,CAST(CASE event WHEN 'decrypt_done' THEN json_extract(props,'$.decrypt_ms')
    ELSE json_extract(props,'$.transcode_ms') END AS REAL) AS ms FROM events WHERE ts BETWEEN ? AND ?
    AND event IN ('decrypt_done','transcode_done')`)
  const rank=(values:number[],fraction:number)=>values.sort((a,b)=>a-b)[Math.floor((values.length-1)*fraction)]??null
  for(const [from,to] of [[day,day+2*DAY-1],[day+DAY-1,day+DAY+60],[day+DAY,day+2*DAY-1]]){
    const rows=raw.all(from,to) as {event:string;file_id:string|null;ms:number|null}[]
    const decrypt=rows.filter(r=>r.event==='decrypt_done'&&r.ms!==null).map(r=>r.ms!)
    const transcode=rows.filter(r=>r.event==='transcode_done'&&r.ms!==null).map(r=>r.ms!)
    const files=new Map<string,number>()
    for(const r of rows) if(r.file_id!==null&&r.ms!==null) files.set(r.file_id,(files.get(r.file_id)??0)+r.ms)
    const totals=[...files.values()].filter(n=>n>0)
    const {per_file,percentiles_ready}=await read('stats/perf',from,to)
    assert.equal(percentiles_ready,true)
    for(const fraction of [0.5,0.95]) {
      const suffix=fraction===0.5?'p50_ms':'p95_ms'
      assert.equal(per_file['decrypt_'+suffix],rank(decrypt,fraction))
      assert.equal(per_file['transcode_'+suffix],rank(transcode,fraction))
      assert.equal(per_file['convert_e2e_'+suffix],rank(totals,fraction))
    }
  }
  insert(day+2*DAY,'transcode_done','cross',100)
  const invalidated=await read('stats/perf')
  assert.equal(invalidated.percentiles_ready,false)
  buildPerfDay(day);buildPerfDay(day+DAY)
  const rebuilt=await read('stats/perf')
  assert.equal(rebuilt.percentiles_ready,true)
  process.env.REPORT_RAW_REPORTS='performance'
  try {
    const rawResult=await read('stats/perf')
    assert.deepEqual(rawResult,rebuilt)
  } finally { delete process.env.REPORT_RAW_REPORTS }
  // A custom range through the end of today reads today directly.
  const today=bucket(Date.now())
  const current=await read('stats/perf',today,today+DAY-1)
  assert.equal(current.percentiles_ready,true)
  // Remove these fixtures so the existing tests keep their original counts.
  db.prepare("DELETE FROM events WHERE file_id='cross' OR (file_id IS NULL AND event='decrypt_done')").run()
  buildDay(day);buildDay(day+DAY);buildPerfDay(day);buildPerfDay(day+DAY)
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

test('interactive reports are independent of a slow detail job and cancellation respects shared subscribers',async()=>{
  const {Hono}=await import('hono')
  const {reportGateway,closeIdleReportReader}=await import('./gateway.js')
  const app=new Hono().route('/api/admin',reportGateway)
  const preload=join(dir,'detail-delay.cjs')
  writeFileSync(preload,`if(process.send){const send=process.send.bind(process);
    process.send=(message,...args)=>{if(message?.type==='report_result'&&message.body?.includes('"total"')){
      setTimeout(()=>send(message,...args),4000);return true
    }return send(message,...args)}}`)
  const previous=process.env.NODE_OPTIONS
  process.env.NODE_OPTIONS='--require='+preload
  const cookie='admin_token='+token
  const request=(path:string,sub:string)=>app.request('http://local/api/admin/'+path,{headers:{cookie,prefer:'respond-async','x-report-subscription':sub}})
  const cancel=(sub:string)=>app.request('http://local/api/admin/report-cancel',{method:'POST',headers:{cookie,'content-type':'application/json'},body:JSON.stringify({subscription:sub})})
  const one='subscription-first-0001',two='subscription-second-0002'
  try {
    const detail=request('uploads?range=today&page=33',one)
    await new Promise(r=>setTimeout(r,200))
    const shared=request('uploads?range=today&page=33',two)
    const started=performance.now()
    const fast=await request('stats/perf-timeseries?range=today','subscription-fast-0003')
    assert.equal(fast.status,200)
    assert.ok(performance.now()-started<1200)
    await cancel(one)
    assert.equal((await detail).status,202)
    assert.equal((await shared).status,202)
    const last=await request('uploads?range=today&page=33',two)
    assert.equal(last.status,202)
    await cancel(two)
    // A completed canceled job is removed immediately; the next request can run.
    const fresh=request('stats/format-distribution?range=today','subscription-format-0004')
    assert.equal((await fresh).status,200)
    await new Promise(r=>setTimeout(r,200))
  }finally{
    if(previous===undefined)delete process.env.NODE_OPTIONS
    else process.env.NODE_OPTIONS=previous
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
  for (const table of ['report_sessions', 'report_buttons', 'report_days', 'report_activity_days','report_visitor_days','report_visitor_day_state','report_perf_days','report_list_days']) {
    assert.equal(db.prepare(`SELECT count(*) FROM ${table}`).pluck().get(), 0, table)
  }
  const result = await read('visitors', day, fresh)
  assert.equal(result.total, 1)
  assert.equal(result.rows[0].visitor_id, 'current-visitor')
})

test('empty archive has zero samples and ready empty percentiles', async () => {
  db.exec('DELETE FROM events')
  const result=await read('stats/perf',day-365*DAY,day)
  assert.equal(result.percentiles_ready,true)
  assert.equal(result.per_file.decrypt_n,0)
  assert.equal(result.per_file.decrypt_p95_ms,null)
})

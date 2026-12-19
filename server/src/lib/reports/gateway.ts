import { cancelOverviewSubscription } from '../overview/client.js'
import { Hono } from 'hono'
import { requireAdmin } from '../../middleware/auth.js'
import { ReportExecutor, busy, type Job } from './executor.js'
import { useRawRows } from './readMode.js'

const jobs = new Map<string, Job>()
const interactive = new ReportExecutor('interactive')
const detail = new ReportExecutor('detail')
const routes = new Map([
  ['/api/admin/stats/perf', 'performance'],
  ['/api/admin/stats/perf-timeseries', 'performance'],
  ['/api/admin/stats/format-distribution', 'formats'],
  ['/api/admin/uploads/timeseries', 'uploads'],
  ['/api/admin/uploads/by-format', 'uploadFormats'],
])
function executor(url: URL) {
  const report = routes.get(url.pathname)
  return report && process.env.REPORT_INTERACTIVE_LANE !== 'disabled' && !useRawRows(report) ? interactive : detail
}

export const reportGateway = new Hono()
for (const prefix of ['stats', 'uploads', 'downloads', 'successes', 'failures', 'visitors']) {
  reportGateway.get('/' + prefix + '/*', requireAdmin, async c => {
    const url = new URL(c.req.url)
    url.searchParams.sort()
    const key = JSON.stringify([(c as any).get('admin').uid, url.pathname, url.search])
    const now = Date.now()
    const lane = executor(url)
    const subscription = c.req.header('x-report-subscription')
    const token = subscription && /^[a-z0-9-]{16,64}$/i.test(subscription) ? subscription : undefined
    for (const [id, task] of jobs) {
      if (task.result && now - task.started > 30_000) jobs.delete(id)
    }
    let job = jobs.get(key)
    const legacy = c.req.header('prefer') !== 'respond-async'
    if (job?.result && c.req.header('cache-control') === 'no-cache') job = undefined
    if (!job) {
      // 已完成响应按字节和条数淘汰；在途作业单独受队列上限约束。
      let bytes = 0
      for (const [id, saved] of [...jobs].reverse()) {
        if (!saved.result) continue
        bytes += Buffer.byteLength(saved.result.body)
        if (bytes > 8 * 1024 * 1024 || jobs.size >= 64) jobs.delete(id)
      }
      if (jobs.size >= 64 || lane.pending >= 8) return c.json({ error: 'report_busy' }, 503)
      let finish!: () => void
      const ready = new Promise<void>(resolve => { finish = resolve })
      job = { url: url.href, cookie: c.req.header('cookie') ?? '', started: now, lastPoll: now, legacy, anonymousPoll: !token, subscriptions: new Set(token ? [token] : []), ready, finish }
      jobs.set(key, job)
      lane.enqueue(job)
    }
    if (token) job.subscriptions.add(token)
    else job.anonymousPoll = true
    job.lastPoll = now
    if (legacy) { job.legacy = true; await job.ready }
    if (!job.result) {
      let timer: NodeJS.Timeout | undefined
      await Promise.race([job.ready, new Promise<void>(resolve => { timer = setTimeout(resolve, 1200) })])
      clearTimeout(timer)
    }
    if (!job.result) return c.json({ status: 'processing' }, 202, { 'Retry-After': '1' })
    return new Response(job.result.body, { status: job.result.status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } })
  })
}

// 同一管理员和查询可共享作业；只取消当前页面订阅，保留其他标签页的订阅。
reportGateway.post('/report-cancel', requireAdmin, async c => {
  const payload = await c.req.json().catch(() => null) as { subscription?: unknown } | null
  if (typeof payload?.subscription !== 'string') return c.json({ error: 'invalid_subscription' }, 400)
  const uid = (c as any).get('admin').uid
  cancelOverviewSubscription(uid, payload.subscription)
  for (const [key, job] of jobs) {
    if (job.result || JSON.parse(key)[0] !== uid || !job.subscriptions.delete(payload.subscription)) continue
    if (!job.subscriptions.size && !job.legacy && !job.anonymousPoll) {
      jobs.delete(key)
      executor(new URL(job.url)).cancel(job)
    }
  }
  return c.json({ ok: true })
})

export function closeIdleReportReader() {
  interactive.closeIdle()
  detail.closeIdle()
  for (const [key, job] of jobs) if (job.result) jobs.delete(key)
}

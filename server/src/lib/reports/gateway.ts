import { reportLogPath } from './logPath.js'
import { fork, type ChildProcess } from 'node:child_process'
import { Hono } from 'hono'
import { requireAdmin } from '../../middleware/auth.js'

type Reply = { status: number; body: string }
type Job = {
  url: string; cookie: string; started: number; result?: Reply
  lastPoll: number; legacy: boolean
  ready: Promise<void>; finish: () => void
}
const jobs = new Map<string, Job>()
const queue: Job[] = []
let active = false
let idleTimer: NodeJS.Timeout | undefined
let child: ChildProcess | undefined
const busy: Reply = { status: 503, body: '{"error":"report_busy"}' }

function next() {
  if (active || !queue.length) return
  const job = queue.shift()!
  if (!job.legacy && Date.now() - job.lastPoll > 20_000) {
    job.result = busy
    job.finish()
    return next()
  }
  const start = Date.now()
  clearTimeout(idleTimer)
  active = true
  const source = import.meta.url.endsWith('.ts')
  if (child && !child.connected) child = undefined
  const runner = child ??= fork(new URL(source ? './child.ts' : './child.js', import.meta.url), [], {
    execArgv: ['--max-old-space-size=192', ...(source ? ['--import', 'tsx'] : [])],
    env: { ...process.env, MUSICZH_REPORT_READER: '1' },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  })
  const done = (reply: Reply) => {
    clearInterval(timer)
    runner.off('message', onMessage)
    runner.off('exit', crashed)
    runner.off('error', crashed)
    const path = reportLogPath(new URL(job.url))
    console.log(JSON.stringify({
      type: 'report_query', path, queue_ms: start - job.started, duration_ms: Date.now() - start,
      status: reply.status, response_bytes: Buffer.byteLength(reply.body)
    }))
    job.cookie = ''
    job.result = reply
    job.started = Date.now()
    job.finish()
    active = false
    if (queue.length) next()
    else idleTimer = setTimeout(closeIdleReportReader, 60_000).unref()
  }
  const crashed = () => {
    child = undefined
    done(busy)
  }
  const onMessage = (message: unknown) => {
    if (!message || typeof message !== 'object' || !('type' in message) || message.type !== 'report_result') return
    if ('status' in message && typeof message.status === 'number' && 'body' in message && typeof message.body === 'string') {
      done({ status: message.status, body: message.body })
    }
  }
  const timer = setInterval(() => {
    if (Date.now() - start >= 600_000 || (!job.legacy && Date.now() - job.lastPoll > 20_000)) runner.kill('SIGKILL')
  }, 1000)
  runner.on('message', onMessage)
  runner.once('exit', crashed)
  runner.once('error', crashed)
  runner.send({ type: 'report_request', url: job.url, cookie: job.cookie })
}

export const reportGateway = new Hono()
for (const prefix of ['stats', 'uploads', 'downloads', 'successes', 'failures', 'visitors']) {
  reportGateway.get('/' + prefix + '/*', requireAdmin, async c => {
    const url = new URL(c.req.url)
    url.searchParams.sort()
    const key = JSON.stringify([(c as any).get('admin').uid, url.pathname, url.search])
    const now = Date.now()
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
      if (jobs.size >= 64 || queue.length >= 8) return c.json({ error: 'report_busy' }, 503)
      let finish!: () => void
      const ready = new Promise<void>(resolve => { finish = resolve })
      job = { url: url.href, cookie: c.req.header('cookie') ?? '', started: now, lastPoll: now, legacy, ready, finish }
      jobs.set(key, job)
      queue.push(job)
      next()
    }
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

// 停止接收新任务的调用方可在退出前收回已经空闲的执行器。
export function closeIdleReportReader() {
  if (active || queue.length) return
  clearTimeout(idleTimer)
  child?.kill()
  child = undefined
  jobs.clear()
}

import { fork, type ChildProcess } from 'node:child_process'
import { reportLogPath } from './logPath.js'

export type Reply = { status: number; body: string }
export type Job = {
  url: string; cookie: string; started: number; result?: Reply
  lastPoll: number; legacy: boolean; anonymousPoll: boolean
  subscriptions: Set<string>; canceled?: boolean
  ready: Promise<void>; finish: () => void
}
export const busy: Reply = { status: 503, body: '{"error":"report_busy"}' }

export class ReportExecutor {
  private readonly queue: Job[] = []
  private active: Job | undefined
  private child: ChildProcess | undefined
  private idleTimer: NodeJS.Timeout | undefined

  constructor(private readonly lane: 'interactive' | 'detail') { }

  get pending() { return this.queue.length }

  enqueue(job: Job) {
    this.queue.push(job)
    this.next()
  }

  cancel(job: Job) {
    job.canceled = true
    if (this.active === job) this.child?.kill('SIGKILL')
    else {
      const index = this.queue.indexOf(job)
      if (index >= 0) this.queue.splice(index, 1)
      job.result = busy
      job.finish()
    }
  }

  private next() {
    if (this.active) return
    const job = this.queue.shift()
    if (!job) {
      this.idleTimer = setTimeout(() => this.closeIdle(), 60_000).unref()
      return
    }
    if (job.canceled || (!job.legacy && Date.now() - job.lastPoll > 20_000)) {
      job.result = busy
      job.finish()
      this.next()
      return
    }
    clearTimeout(this.idleTimer)
    const start = Date.now()
    this.active = job
    const source = import.meta.url.endsWith('.ts')
    if (this.child && !this.child.connected) this.child = undefined
    const runner = this.child ??= fork(new URL(source ? './child.ts' : './child.js', import.meta.url), [], {
      execArgv: ['--max-old-space-size=192', ...(source ? ['--import', 'tsx'] : [])],
      env: { ...process.env, MUSICZH_REPORT_READER: '1' },
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    })
    let finished = false
    const done = (reply: Reply) => {
      if (finished) return
      finished = true
      clearInterval(timer)
      runner.off('message', onMessage)
      runner.off('exit', crashed)
      runner.off('error', crashed)
      console.log(JSON.stringify({
        type: 'report_query', path: reportLogPath(new URL(job.url)), lane: this.lane,
        queue_ms: start - job.started, duration_ms: Date.now() - start,
        status: reply.status, response_bytes: Buffer.byteLength(reply.body),
      }))
      job.cookie = ''
      job.result = reply
      job.started = Date.now()
      job.finish()
      this.active = undefined
      this.next()
    }
    const crashed = () => {
      if (finished) return
      this.child = undefined
      done(busy)
    }
    const onMessage = (message: unknown) => {
      if (!message || typeof message !== 'object' || !('type' in message) || message.type !== 'report_result') return
      if ('status' in message && typeof message.status === 'number' && 'body' in message && typeof message.body === 'string') {
        done({ status: message.status, body: message.body })
      }
    }
    const timer = setInterval(() => {
      const deadline = this.lane === 'interactive' ? 15_000 : 600_000
      if (Date.now() - start >= deadline || (!job.legacy && Date.now() - job.lastPoll > 20_000)) runner.kill('SIGKILL')
    }, 1000)
    runner.on('message', onMessage)
    runner.once('exit', crashed)
    runner.once('error', crashed)
    runner.send({ type: 'report_request', url: job.url, cookie: job.cookie }, (error) => {
      if (error) { runner.kill(); crashed() }
    })
  }

  closeIdle() {
    if (this.active || this.queue.length) return
    clearTimeout(this.idleTimer)
    this.child?.kill()
    this.child = undefined
  }
}

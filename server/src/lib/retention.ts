import { fork, type ChildProcess } from 'node:child_process'

let task: ChildProcess | undefined

export function runRetention() {
  if (task) return
  const source = import.meta.url.endsWith('.ts')
  task = fork(new URL(source ? '../scripts/expireEvents.ts' : '../scripts/expireEvents.js', import.meta.url), [], {
    execArgv: source ? ['--import','tsx'] : [], stdio:['ignore','inherit','inherit','ipc'],
  })
  task.once('error', error => console.error('[retention]',error))
  task.once('exit', code => {
    task = undefined
    if (code) console.error('[retention] exited',code)
  })
}

// 计算"下一个 03:00"的延迟毫秒数
function msUntilNext03(): number {
  const now = new Date()
  const target = new Date(now)
  target.setHours(3, 0, 0, 0)
  if (target.getTime() <= now.getTime()) target.setDate(target.getDate() + 1)
  return target.getTime() - now.getTime()
}

export function startRetentionCron() {
  const tick = () => {
    try { runRetention() } catch (err) { console.error('[retention] failed', err) }
    setTimeout(tick, 24 * 60 * 60 * 1000)
  }
  setTimeout(tick, msUntilNext03())
  console.log(`[retention] scheduled, first run in ${Math.round(msUntilNext03() / 60000)} min`)
}

import { fork } from 'node:child_process'

export function startReportMaintenance() {
  if (process.env.REPORT_MAINTENANCE === 'paused') return
  const source = import.meta.url.endsWith('.ts')
  const child = fork(new URL(source ? '../../scripts/reportDays.ts' : '../../scripts/reportDays.js', import.meta.url), [], {
    execArgv: ['--max-old-space-size=192', ...(source ? ['--import', 'tsx'] : [])],
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  })
  child.once('exit', () => setTimeout(startReportMaintenance, 60_000).unref())
}

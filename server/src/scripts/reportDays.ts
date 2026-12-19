import 'dotenv/config'
import { statfsSync } from 'node:fs'
import db from '../db.js'
import { buildActivity } from '../lib/reports/activity.js'
import { buildDay, nextDay } from '../lib/reports/buildDays.js'
import { buildPerfDay, nextPerfDay } from '../lib/reports/perfDistributions.js'
import { buildVisitorDay, nextVisitorDay } from '../lib/reports/visitorFacts.js'
import { buildListDay, nextListDay } from '../lib/reports/listCounts.js'

process.on('disconnect', () => process.exit(0))
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

const builders = [
  { name: 'report_day_built', next: nextDay, build: (day: number) => { buildDay(day); buildActivity(day) } },
  { name: 'report_perf_day_built', next: nextPerfDay, build: buildPerfDay },
  { name: 'report_visitor_day_built', next: nextVisitorDay, build: buildVisitorDay },
  { name: 'report_list_day_built', next: nextListDay, build: buildListDay },
]
do {
  const hour = new Date().getHours()
  if (hour === 3 || hour === 4) { await sleep(60_000); continue }
  const disk = statfsSync(db.name)
  const freeBytes = disk.bavail * disk.bsize
  const reserveMiB = Number(process.env.REPORT_RESERVE_MIB ?? 1024)
  if (freeBytes < Math.max(0, reserveMiB) * 1048576) {
    console.warn('[report-maintenance] paused for disk capacity', { freeBytes })
    await sleep(60_000)
    continue
  }
  // Fill the newest missing day across all report families before moving backward.
  const pending = builders.flatMap(builder => {
    const day = builder.next()
    return day === undefined ? [] : [{ builder, day }]
  }).sort((a, b) => b.day - a.day)
  const task = pending[0]
  if (!task && process.argv.includes('--once')) break
  if (task) {
    const start = Date.now()
    task.builder.build(task.day)
    console.log(JSON.stringify({ event: task.builder.name, day: task.day, ms: Date.now() - start }))
  }
  await sleep(task ? 2000 : 30_000)
} while (true)

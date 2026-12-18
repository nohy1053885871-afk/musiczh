import { statfsSync } from 'node:fs'
import db from '../db.js'
import { buildActivity } from '../lib/reports/activity.js'
import 'dotenv/config'
import { buildDay, nextDay } from '../lib/reports/buildDays.js'

process.on('disconnect', () => process.exit(0))
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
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
  const day = nextDay()
  if (day === undefined && process.argv.includes('--once')) break
  if (day !== undefined) {
    const start = Date.now()
    const updated = buildDay(day)
    buildActivity(day)
    console.log(JSON.stringify({ event: 'report_day_built', day, updated, ms: Date.now() - start }))
  }
  await sleep(day === undefined ? 30_000 : 2000)
} while (true)

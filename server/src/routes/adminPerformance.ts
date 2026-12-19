import { Hono } from 'hono'
import db from '../db.js'
import { readPerfDistributions } from '../lib/reports/perfDistributions.js'
import { parseTimeRange } from '../lib/timeRange.js'
import { reportRows } from '../lib/reports/daily.js'

const adminStats = new Hono()
// 性能分析（v0.6.4）：解密 / 转码耗时聚合，供运营后台「性能分析」tab 消费
// 口径锁定：
//  · 只统计成功事件 decrypt_done / transcode_done 的 *_ms 字段（失败事件虽带 *_ms 但不计入）
//  · 纯 MP3 直传无 done 事件，天然不计入；旧版客户端无 *_ms 字段的行被 IS NOT NULL 过滤
//  · 均值 / 每 MB 一律 ratio-of-sums（Σ耗时 ÷ Σ次数 或 Σ耗时 ÷ Σ MB）
//  · file_size 在 decrypt_done = 原始加密字节、在 transcode_done = 转码输入(解密产物)字节，各为本阶段处理量
//  · #1「转换」均值按处理次数 (Nd+Nt)；其分位数刻意改用「整文件端到端」分布（避免快解密+慢转码双峰混合无意义）
//  · 分位数为近似 floor-rank：空集 / n=1 时 OFFSET 落 0，子查询无行返回 NULL，不会出现负 OFFSET
// ⚠️ 前端对缺失字段须显式显示 '-'，不要 ?? 0，避免后端漏部署被伪装成"零耗时"
adminStats.get('/perf', (c) => {
  const { from, to, range } = parseTimeRange(c)
  const MB = 1048576
  const div = (num: number, den: number) => (den > 0 ? num / den : null)

  const { rows, distribution } = db.transaction(() => ({
    rows: reportRows('performance', from, to),
    distribution: readPerfDistributions(from, to),
  }))()
  type Totals = { s_ms: number; s_bytes: number; n: number }
  const empty = (): Totals => ({ s_ms: 0, s_bytes: 0, n: 0 })
  const combine = (target: Totals, row: Totals) => {
    target.s_ms += row.s_ms ?? 0
    target.s_bytes += row.s_bytes ?? 0
    target.n += row.n
  }
  const d = empty(), t = empty()
  const sources = new Map<string, Map<string | null, Totals>>()
  for (const row of rows) {
    combine(row.event === 'decrypt_done' ? d : t, row as Totals)
    const bySource = sources.get(row.event) ?? new Map<string | null, Totals>()
    sources.set(row.event, bySource)
    const total = bySource.get(row.source) ?? empty()
    combine(total, row as Totals)
    bySource.set(row.source, total)
  }
  const unknown = { p50: null, p95: null }
  const dp = distribution?.decrypt ?? unknown
  const tp = distribution?.transcode ?? unknown
  const e2e = distribution?.files ?? unknown
  const per_file = {
    convert_avg_ms: div(d.s_ms + t.s_ms, d.n + t.n), // 按处理次数
    convert_e2e_p50_ms: e2e.p50,
    convert_e2e_p95_ms: e2e.p95,
    decrypt_avg_ms: div(d.s_ms, d.n),
    decrypt_p50_ms: dp.p50,
    decrypt_p95_ms: dp.p95,
    transcode_avg_ms: div(t.s_ms, t.n),
    transcode_p50_ms: tp.p50,
    transcode_p95_ms: tp.p95,
    decrypt_n: d.n,
    transcode_n: t.n,
  }

  const per_mb = {
    convert_ms_per_mb: div(d.s_ms + t.s_ms, (d.s_bytes + t.s_bytes) / MB),
    decrypt_ms_per_mb: div(d.s_ms, d.s_bytes / MB),
    transcode_ms_per_mb: div(t.s_ms, t.s_bytes / MB),
  }

  // 按来源拆分：decrypt_done.source ∈ ncm/kgm/vpr/qmc；transcode_done.source 为 NULL = 原始 flac/ogg 直传
  const bySourceRows = (event: string) => [...(sources.get(event) ?? new Map())].map(([source, total]) => ({ source, ...total }))

  type SourceSlot = {
    source: string | null
    decrypt_ms_per_mb: number | null
    transcode_ms_per_mb: number | null
    decrypt_n: number
    transcode_n: number
  }
  const sourceMap = new Map<string, SourceSlot>()
  const slot = (s: string | null): SourceSlot => {
    const k = s ?? '__raw__'
    let v = sourceMap.get(k)
    if (!v) {
      v = { source: s, decrypt_ms_per_mb: null, transcode_ms_per_mb: null, decrypt_n: 0, transcode_n: 0 }
      sourceMap.set(k, v)
    }
    return v
  }
  for (const r of bySourceRows('decrypt_done')) {
    const v = slot(r.source)
    v.decrypt_ms_per_mb = div(r.s_ms, r.s_bytes / MB)
    v.decrypt_n = r.n
  }
  for (const r of bySourceRows('transcode_done')) {
    const v = slot(r.source)
    v.transcode_ms_per_mb = div(r.s_ms, r.s_bytes / MB)
    v.transcode_n = r.n
  }
  const by_source = [...sourceMap.values()].sort(
    (a, b) => b.decrypt_n + b.transcode_n - (a.decrypt_n + a.transcode_n),
  )

  return c.json({ range, from, to, per_file, per_mb, by_source, percentiles_ready: distribution !== null })
})

// 性能分析 - 按来源拆分的「每 MB 耗时」按天趋势（v0.6.4）
// 折线图消费：x=天（本地时区桶），每条线 = 一个来源；解密 / 转码各一组
// 每个 (天,来源) 的点 = SUM(ms) / SUM(MB)（ratio-of-sums，与 /perf 口径一致）；该天该来源无样本 → 不出点
adminStats.get('/perf-timeseries', (c) => {
  const { from, to, range } = parseTimeRange(c)
  const MB = 1048576

  type Row = { day: number; source: string | null; s_bytes: number; s_ms: number; event: string }
  const samples = reportRows('performance', from, to) as Row[]
  const combined = new Map<string, Row>()
  for (const row of samples) {
    const key = JSON.stringify([row.day, row.source])
    const sum = combined.get(key) ?? { ...row, s_bytes: 0, s_ms: 0 }
    sum.s_bytes += row.s_bytes ?? 0
    sum.s_ms += row.s_ms ?? 0
    combined.set(key, sum)
  }
  const build = (rows: Array<{ day: number; source: string | null; s_ms: number; s_bytes: number }>) => {
    const sources = new Set<string>()
    const byDay = new Map<number, Record<string, number | null>>()
    for (const r of rows) {
      const key = r.source ?? '__raw__'
      sources.add(key)
      let pt = byDay.get(r.day)
      if (!pt) {
        pt = { day: r.day }
        byDay.set(r.day, pt)
      }
      pt[key] = r.s_bytes > 0 ? r.s_ms / (r.s_bytes / MB) : null
    }
    const points = [...byDay.values()].sort((a, b) => (a.day as number) - (b.day as number))
    return { sources: [...sources], points }
  }

  return c.json({
    range,
    from,
    to,
    convert: build([...combined.values()]),
    decrypt: build(samples.filter(row => row.event === 'decrypt_done')),
    transcode: build(samples.filter(row => row.event === 'transcode_done')),
  })
})

export default adminStats

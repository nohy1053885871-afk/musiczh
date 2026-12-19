import { listRows } from './reports/listCounts.js'
import db from '../db.js'

export type BrowserCompatStatsRow = {
  browser_family: string
  detected_version: string
  required_version: string
  view_pv: number
  view_uv: number
  confirm_pv: number
  confirm_uv: number
  close_pv: number
  close_uv: number
}

export function getBrowserCompatStats(
  from: number,
  to: number,
): BrowserCompatStatsRow[] {
  const rows = listRows('compat', from, to)
  if (rows) {
    const groups = new Map<string, { values: BrowserCompatStatsRow; visitors: Record<string, Set<string>> }>()
    for (const row of rows) {
      const dimensions = [String(row.browser_family ?? 'unknown'), String(row.detected_version ?? 'unknown'), String(row.required_version ?? 'unknown')]
      const key = JSON.stringify(dimensions)
      const group = groups.get(key) ?? {
        values: {
          browser_family: dimensions[0], detected_version: dimensions[1], required_version: dimensions[2],
          view_pv: 0, view_uv: 0, confirm_pv: 0, confirm_uv: 0, close_pv: 0, close_uv: 0
        },
        visitors: { view: new Set<string>(), confirm: new Set<string>(), close: new Set<string>() },
      }
      const event = row.event!.replace('dialog_browser_compat_', '') as 'view' | 'confirm' | 'close'
      group.values[`${event}_pv`] += row.n
      if (row.visitor_id !== undefined) group.visitors[event].add(row.visitor_id)
      groups.set(key, group)
    }
    return [...groups.values()].map(({ values, visitors }) => ({ ...values, view_uv: visitors.view.size, confirm_uv: visitors.confirm.size, close_uv: visitors.close.size }))
      .sort((a, b) => b.view_pv - a.view_pv || a.browser_family.localeCompare(b.browser_family) || a.detected_version.localeCompare(b.detected_version))
  }
  return db
    .prepare(
      `SELECT COALESCE(json_extract(props,'$.browser_family'), 'unknown') AS browser_family,
              COALESCE(json_extract(props,'$.detected_version'), 'unknown') AS detected_version,
              COALESCE(json_extract(props,'$.required_version'), 'unknown') AS required_version,
              SUM(CASE WHEN event = 'dialog_browser_compat_view' THEN 1 ELSE 0 END) AS view_pv,
              COUNT(DISTINCT CASE WHEN event = 'dialog_browser_compat_view' THEN visitor_id END) AS view_uv,
              SUM(CASE WHEN event = 'dialog_browser_compat_confirm' THEN 1 ELSE 0 END) AS confirm_pv,
              COUNT(DISTINCT CASE WHEN event = 'dialog_browser_compat_confirm' THEN visitor_id END) AS confirm_uv,
              SUM(CASE WHEN event = 'dialog_browser_compat_close' THEN 1 ELSE 0 END) AS close_pv,
              COUNT(DISTINCT CASE WHEN event = 'dialog_browser_compat_close' THEN visitor_id END) AS close_uv
         FROM events
        WHERE ts >= ? AND ts <= ?
          AND event IN (
            'dialog_browser_compat_view',
            'dialog_browser_compat_confirm',
            'dialog_browser_compat_close'
          )
        GROUP BY browser_family, detected_version, required_version
        ORDER BY view_pv DESC, browser_family, detected_version`,
    )
    .all(from, to) as BrowserCompatStatsRow[]
}

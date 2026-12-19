// Shared precedence for both upload detail and daily counts.
export function uploadStatusSql(alias: string) {
  return `CASE WHEN ${alias}.event='upload_reject' THEN NULL
    WHEN ${alias}.file_id IS NULL THEN 'legacy'
    WHEN EXISTS(SELECT 1 FROM events d WHERE d.file_id=${alias}.file_id AND d.event IN ('decrypt_done','transcode_done')) THEN 'success'
    WHEN EXISTS(SELECT 1 FROM events d WHERE d.file_id=${alias}.file_id AND d.event IN ('decrypt_fail','transcode_fail')) THEN 'failed'
    WHEN EXISTS(SELECT 1 FROM events d WHERE d.file_id=${alias}.file_id AND d.event IN ('decrypt_abandon','transcode_abandon')) THEN 'abandoned'
    ELSE 'pending' END`
}

export const listQueries = {
  uploads: `SELECT b.event,json_extract(b.props,'$.file_ext') AS ext,json_extract(b.props,'$.reject_reason') AS reason,
    ${uploadStatusSql('b')} AS status,count(*) AS n FROM events b
    WHERE b.ts BETWEEN ? AND ? AND b.event IN ('upload_attempt','upload_reject')
    GROUP BY event,ext,reason,status`,
  successes: `SELECT event,json_extract(props,'$.file_ext') AS ext,count(*) AS n FROM events
    WHERE ts BETWEEN ? AND ? AND event IN ('decrypt_done','transcode_done') GROUP BY event,ext`,
  downloads: `SELECT event,json_extract(props,'$.file_ext') AS ext,json_extract(props,'$.download_kind') AS kind,count(*) AS n
    FROM events WHERE ts BETWEEN ? AND ? AND event IN ('download_done','download_fail') GROUP BY event,ext,kind`,
  compat: `SELECT event,visitor_id,
    coalesce(json_extract(props,'$.browser_family'),'unknown') AS browser_family,
    coalesce(json_extract(props,'$.detected_version'),'unknown') AS detected_version,
    coalesce(json_extract(props,'$.required_version'),'unknown') AS required_version,
    count(*) AS n FROM events WHERE ts BETWEEN ? AND ?
    AND event IN ('dialog_browser_compat_view','dialog_browser_compat_confirm','dialog_browser_compat_close')
    GROUP BY event,visitor_id,browser_family,detected_version,required_version`,
  failures: `SELECT stage,file_ext AS ext,error_code AS code,count(*) AS n FROM failures WHERE ts BETWEEN ? AND ?
    GROUP BY stage,ext,code`,
}
export type ListKind = keyof typeof listQueries
export type CountRow = { event?: string; ext?: string | null; reason?: string | null; status?: string | null; kind?: string | null; stage?: string; code?: string | null; visitor_id?: string; browser_family?: string; detected_version?: string; required_version?: string; n: number }

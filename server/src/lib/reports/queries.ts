import { DAY_MS, DAY_BUCKET_SQL, dayBucket, TZ_OFFSET_MS } from '../overview/shared.js'
export { DAY_MS as DAY, dayBucket as bucket, TZ_OFFSET_MS as offset }

export const queries = {
  performance: `SELECT ${DAY_BUCKET_SQL} AS day,
                json_extract(props,'$.source') AS source, event,
                SUM(CAST((CASE event WHEN 'decrypt_done' THEN json_extract(props,'$.decrypt_ms') ELSE json_extract(props,'$.transcode_ms') END) AS REAL)) AS s_ms,
                SUM(CAST(json_extract(props,'$.file_size') AS REAL)) AS s_bytes,
                COUNT(*) AS n
           FROM events
          WHERE ts >= ? AND ts <= ? AND event IN ('decrypt_done','transcode_done')
            AND (CASE event WHEN 'decrypt_done' THEN json_extract(props,'$.decrypt_ms') ELSE json_extract(props,'$.transcode_ms') END) IS NOT NULL
          GROUP BY day, source, event
          ORDER BY day`,
  formats: `SELECT json_extract(props,'$.file_ext') AS ext,
              SUM(CASE WHEN event = 'decrypt_done' THEN 1 ELSE 0 END) AS success,
              SUM(CASE WHEN event = 'decrypt_fail' THEN 1 ELSE 0 END) AS fail
         FROM events
        WHERE ts >= ? AND ts <= ?
          AND event IN ('decrypt_done','decrypt_fail')
          AND json_extract(props,'$.file_ext') IS NOT NULL
        GROUP BY ext
        ORDER BY ext`,
  uploads: `SELECT ${DAY_BUCKET_SQL} AS day,
              SUM(CASE WHEN event = 'upload_attempt' THEN 1 ELSE 0 END) AS attempt,
              SUM(CASE WHEN event = 'upload_reject'
                        AND COALESCE(json_extract(props,'$.reject_reason'),'') != 'LARGE_BATCH_DISMISSED'
                       THEN 1 ELSE 0 END) AS reject_total,
              SUM(CASE WHEN event = 'upload_reject' AND json_extract(props,'$.reject_reason') = 'FORMAT_UNSUPPORTED' THEN 1 ELSE 0 END) AS reject_format,
              SUM(CASE WHEN event = 'upload_reject' AND json_extract(props,'$.reject_reason') = 'SIZE_EXCEEDED'       THEN 1 ELSE 0 END) AS reject_size,
              SUM(CASE WHEN event = 'upload_reject' AND json_extract(props,'$.reject_reason') = 'QUEUE_FULL'          THEN 1 ELSE 0 END) AS reject_queue,
              SUM(CASE WHEN event = 'upload_reject' AND json_extract(props,'$.reject_reason') = 'LARGE_BATCH_DISMISSED' THEN 1 ELSE 0 END) AS user_dismissed
         FROM events
        WHERE ts >= ? AND ts <= ?
          AND event IN ('upload_attempt','upload_reject')
        GROUP BY day ORDER BY day`,
  uploadFormats: `SELECT ${DAY_BUCKET_SQL} AS day,
              json_extract(props,'$.file_ext') AS ext,
              COUNT(*) AS total,
              SUM(CASE WHEN file_id IS NOT NULL AND EXISTS (
                SELECT 1 FROM events d WHERE d.file_id = events.file_id
                  AND d.event IN ('decrypt_done','transcode_done')
              ) THEN 1 ELSE 0 END) AS success,
              SUM(CASE WHEN file_id IS NOT NULL AND EXISTS (
                SELECT 1 FROM events d WHERE d.file_id = events.file_id
                  AND d.event IN ('decrypt_fail','transcode_fail')
              ) THEN 1 ELSE 0 END) AS fail
         FROM events
        WHERE ts >= ? AND ts <= ?
          AND event = 'upload_attempt'
          AND json_extract(props,'$.file_ext') IS NOT NULL
        GROUP BY day, ext
        ORDER BY day ASC`,
}
export type Report = keyof typeof queries

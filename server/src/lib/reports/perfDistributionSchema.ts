import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import { DAY, offset } from './queries.js'

export const success = "event IN ('decrypt_done','transcode_done')"
export const duration = "CAST(CASE event WHEN 'decrypt_done' THEN json_extract(props,'$.decrypt_ms') ELSE json_extract(props,'$.transcode_ms') END AS REAL)"

export function installPerfDistributions(database: Database.Database) {
  database.exec(`CREATE TABLE IF NOT EXISTS report_perf_days (
    day INTEGER PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0, payload TEXT
  )`)
  const version = createHash('sha256').update(JSON.stringify({ duration, offset, fileAttributionVersion: 1 })).digest('hex')
  database.exec('CREATE TABLE IF NOT EXISTS report_perf_schema (id INTEGER PRIMARY KEY CHECK(id=1),version TEXT NOT NULL)')
  database.transaction(() => {
    const previous = database.prepare('SELECT version FROM report_perf_schema WHERE id=1').pluck().get()
    if (previous === version) return
    database.exec('UPDATE report_perf_days SET revision=revision+1,payload=NULL')
    database.prepare('INSERT OR REPLACE INTO report_perf_schema VALUES(1,?)').run(version)
  }).immediate()
  for (const [action, row] of [['INSERT', 'NEW'], ['DELETE', 'OLD']]) {
    const day = (column: string) => `((${column}+${offset})/${DAY})*${DAY}-${offset}`
    database.exec(`CREATE TRIGGER IF NOT EXISTS report_perf_${action}_v1 AFTER ${action} ON events
      WHEN ${row}.event IN ('decrypt_done','transcode_done') BEGIN
        UPDATE report_perf_days SET revision=revision+1,payload=NULL WHERE day=${day(row + '.ts')};
        UPDATE report_perf_days SET revision=revision+1,payload=NULL WHERE day IN (
          SELECT ${day('ts')} FROM events WHERE file_id=${row}.file_id AND ${success}
        );
      END`)
  }
}


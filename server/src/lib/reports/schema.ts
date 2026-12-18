import type Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { DAY, offset, queries } from './queries.js'

export function installReportDays(db: Database.Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS report_days (
    day INTEGER PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0, payload TEXT
  )`)
  db.exec(`CREATE TABLE IF NOT EXISTS report_activity_days(
    day INTEGER PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0, ready INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS report_sessions(
      day INTEGER NOT NULL, visitor_id TEXT NOT NULL, session_id TEXT NOT NULL, n INTEGER NOT NULL,
      first_id INTEGER NOT NULL,last_id INTEGER NOT NULL,pv_id INTEGER,
      PRIMARY KEY(day,visitor_id,session_id)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS report_buttons(
      day INTEGER NOT NULL,event TEXT NOT NULL,visitor_id TEXT NOT NULL,n INTEGER NOT NULL,
      PRIMARY KEY(day,event,visitor_id)) WITHOUT ROWID;`)
  const version = createHash('sha256').update(JSON.stringify({
    queries, offset, activityVersion: 1, uploadAttributionVersion: 1,
  })).digest('hex')
  db.exec('CREATE TABLE IF NOT EXISTS report_schema_version (id INTEGER PRIMARY KEY CHECK(id=1), version TEXT NOT NULL)')
  db.transaction(() => {
    const previous = db.prepare('SELECT version FROM report_schema_version WHERE id=1').pluck().get()
    if (previous === version) return
    db.exec(`UPDATE report_days SET payload=NULL, revision=revision+1;
      UPDATE report_activity_days SET ready=0, revision=revision+1;`)
    db.prepare('INSERT OR REPLACE INTO report_schema_version VALUES(1,?)').run(version)
  }).immediate()
  for (const [action, row] of [['INSERT', 'NEW'], ['DELETE', 'OLD']]) {
    const day = (column: string) => `((${column} + ${offset}) / ${DAY}) * ${DAY} - ${offset}`
    db.exec(`CREATE TRIGGER IF NOT EXISTS report_activity_${action} AFTER ${action} ON events BEGIN
      UPDATE report_activity_days SET revision=revision+1,ready=0 WHERE day=${day(row + '.ts')};
    END`)
    // 只标记已开始回填的日期；首次读取未回填日期会使用原始事实。
    db.exec(`CREATE TRIGGER IF NOT EXISTS report_days_${action} AFTER ${action} ON events
      WHEN ${row}.event IN ('upload_attempt','upload_reject','decrypt_done','decrypt_fail','transcode_done','transcode_fail')
      BEGIN
        UPDATE report_days SET revision=revision+1, payload=NULL WHERE day=${day(row + '.ts')};
        UPDATE report_days SET revision=revision+1, payload=NULL WHERE day IN (
          SELECT ${day('ts')} FROM events WHERE file_id=${row}.file_id AND event='upload_attempt'
            AND ${row}.event IN ('decrypt_done','decrypt_fail','transcode_done','transcode_fail')
        );
      END`)
  }
}

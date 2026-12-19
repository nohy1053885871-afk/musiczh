import type Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { DAY, offset } from './queries.js'
import { listQueries } from './listQueries.js'

export function installListCounts(db: Database.Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS report_list_days(day INTEGER PRIMARY KEY,revision INTEGER NOT NULL DEFAULT 0,payload TEXT);
    CREATE TABLE IF NOT EXISTS report_list_schema(id INTEGER PRIMARY KEY CHECK(id=1),version TEXT NOT NULL)`)
  const version = createHash('sha256').update(JSON.stringify({ listQueries, offset })).digest('hex')
  db.transaction(() => {
    if (db.prepare('SELECT version FROM report_list_schema WHERE id=1').pluck().get() === version) return
    db.exec(`UPDATE report_list_days SET revision=revision+1,payload=NULL;
      DROP TRIGGER IF EXISTS report_lists_events_INSERT_v1;
      DROP TRIGGER IF EXISTS report_lists_events_DELETE_v1;`)
    db.prepare('INSERT OR REPLACE INTO report_list_schema VALUES(1,?)').run(version)
  }).immediate()
  for (const [action, row] of [['INSERT', 'NEW'], ['DELETE', 'OLD']]) {
    const day = (column: string) => `((${column}+${offset})/${DAY})*${DAY}-${offset}`
    db.exec(`CREATE TRIGGER IF NOT EXISTS report_lists_events_${action}_v2 AFTER ${action} ON events
      WHEN ${row}.event IN ('upload_attempt','upload_reject','decrypt_done','transcode_done','decrypt_fail','transcode_fail',
      'decrypt_abandon','transcode_abandon','download_done','download_fail',
      'dialog_browser_compat_view','dialog_browser_compat_confirm','dialog_browser_compat_close') BEGIN
      UPDATE report_list_days SET revision=revision+1,payload=NULL WHERE day=${day(row + '.ts')};
      UPDATE report_list_days SET revision=revision+1,payload=NULL WHERE day IN(
        SELECT ${day('ts')} FROM events WHERE file_id=${row}.file_id AND event='upload_attempt'
          AND ${row}.event IN ('decrypt_done','transcode_done','decrypt_fail','transcode_fail','decrypt_abandon','transcode_abandon')
      );
      END;
      CREATE TRIGGER IF NOT EXISTS report_lists_failures_${action}_v1 AFTER ${action} ON failures BEGIN
      UPDATE report_list_days SET revision=revision+1,payload=NULL WHERE day=${day(row + '.ts')};
      END`)
  }
}

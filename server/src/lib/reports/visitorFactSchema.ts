import type Database from 'better-sqlite3'
import { DAY, offset } from './queries.js'

export function installVisitorFacts(db: Database.Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS report_visitor_day_state (
    day INTEGER PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0, ready INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS report_visitor_days (
    day INTEGER NOT NULL, visitor_id TEXT NOT NULL, first_ts INTEGER NOT NULL,last_ts INTEGER NOT NULL,
    events INTEGER NOT NULL, first_id INTEGER NOT NULL,last_id INTEGER NOT NULL,pv_id INTEGER,pv_ts INTEGER,
    device TEXT NOT NULL,channel TEXT NOT NULL, PRIMARY KEY(day,visitor_id)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS report_visitor_schema (id INTEGER PRIMARY KEY CHECK(id=1), version TEXT NOT NULL)`)
  const version = '1:' + offset
  db.transaction(() => {
    if (db.prepare('SELECT version FROM report_visitor_schema WHERE id=1').pluck().get() === version) return
    db.exec('UPDATE report_visitor_day_state SET ready=0,revision=revision+1')
    db.prepare('INSERT OR REPLACE INTO report_visitor_schema VALUES(1,?)').run(version)
  }).immediate()
  for (const [action, row] of [['INSERT', 'NEW'], ['DELETE', 'OLD']]) {
    db.exec(`CREATE TRIGGER IF NOT EXISTS report_visitor_${action}_v1 AFTER ${action} ON events BEGIN
      UPDATE report_visitor_day_state SET revision=revision+1,ready=0
      WHERE day=((${row}.ts+${offset})/${DAY})*${DAY}-${offset};
    END`)
  }
}

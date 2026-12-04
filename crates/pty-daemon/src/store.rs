use anyhow::Result;
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

#[derive(Clone)]
pub struct Store(Arc<Mutex<Connection>>);

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct HistoryEntry {
    pub id: i64,
    pub cmd: String,
    pub ts: i64,
    pub source: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct BlockRow {
    pub id: String,
    pub session_id: String,
    pub input: String,
    pub cwd: String,
    pub ctx: String,
    pub ts: i64,
    pub exit_code: i32,
    pub output_json: String,
    /// `user@host` the command ran on over SSH; empty for local commands.
    #[serde(default)]
    pub ssh: String,
}

const BLOCK_RETENTION_DAYS: i64 = 30;

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

fn db_path() -> PathBuf {
    let base = dirs::data_local_dir()
        .unwrap_or_else(|| dirs::home_dir().unwrap_or_default().join(".local/share"));
    base.join("daimon").join("daimon.db")
}

impl Store {
    pub fn open() -> Result<Self> {
        let path = db_path();
        std::fs::create_dir_all(path.parent().unwrap())?;
        // History and block output can hold secrets: owner only (on Linux this folder isn't
        // the token's state folder, so nothing else locks it down).
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(path.parent().unwrap(), std::fs::Permissions::from_mode(0o700))?;
        }
        let conn = Connection::open(&path)?;
        // secure_delete: deleted history/output is zeroed on disk, not left in free pages.
        conn.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA secure_delete=ON;")?;
        conn.execute_batch("
            CREATE TABLE IF NOT EXISTS history (
                id      INTEGER PRIMARY KEY AUTOINCREMENT,
                cmd     TEXT NOT NULL,
                ts      INTEGER NOT NULL,
                source  TEXT NOT NULL DEFAULT 'daimon'
            );
            CREATE UNIQUE INDEX IF NOT EXISTS history_cmd ON history(cmd);
            CREATE INDEX IF NOT EXISTS history_ts ON history(ts DESC);

            CREATE TABLE IF NOT EXISTS blocks (
                id          TEXT PRIMARY KEY,
                session_id  TEXT NOT NULL,
                input       TEXT NOT NULL,
                cwd         TEXT NOT NULL DEFAULT '',
                ctx         TEXT NOT NULL DEFAULT '',
                ts          INTEGER NOT NULL,
                exit_code   INTEGER NOT NULL DEFAULT 0,
                output_json TEXT NOT NULL DEFAULT '[]'
            );
            CREATE INDEX IF NOT EXISTS blocks_session ON blocks(session_id, ts DESC);

            CREATE TABLE IF NOT EXISTS prefs (
                key   TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );

            -- Remembered fixes: a failed command the user resolved by running `fix`, kept so the
            -- same failure can suggest what worked before (learn-from-history).
            CREATE TABLE IF NOT EXISTS fixes (
                failed TEXT NOT NULL,
                fix    TEXT NOT NULL,
                count  INTEGER NOT NULL DEFAULT 1,
                ts     INTEGER NOT NULL,
                PRIMARY KEY (failed, fix)
            );

            CREATE VIRTUAL TABLE IF NOT EXISTS blocks_fts USING fts5(
                id UNINDEXED,
                input,
                cwd UNINDEXED,
                ts UNINDEXED,
                exit_code UNINDEXED,
                content='blocks',
                content_rowid='rowid'
            );

            CREATE TRIGGER IF NOT EXISTS blocks_fts_insert AFTER INSERT ON blocks BEGIN
                INSERT INTO blocks_fts(rowid, id, input, cwd, ts, exit_code)
                VALUES (new.rowid, new.id, new.input, new.cwd, new.ts, new.exit_code);
            END;
            CREATE TRIGGER IF NOT EXISTS blocks_fts_delete AFTER DELETE ON blocks BEGIN
                INSERT INTO blocks_fts(blocks_fts, rowid, id, input, cwd, ts, exit_code)
                VALUES ('delete', old.rowid, old.id, old.input, old.cwd, old.ts, old.exit_code);
            END;
            CREATE TRIGGER IF NOT EXISTS blocks_fts_update AFTER UPDATE ON blocks BEGIN
                INSERT INTO blocks_fts(blocks_fts, rowid, id, input, cwd, ts, exit_code)
                VALUES ('delete', old.rowid, old.id, old.input, old.cwd, old.ts, old.exit_code);
                INSERT INTO blocks_fts(rowid, id, input, cwd, ts, exit_code)
                VALUES (new.rowid, new.id, new.input, new.cwd, new.ts, new.exit_code);
            END;
        ")?;

        // Added later: databases from before have no `ssh` column yet.
        let has_ssh: bool = conn.prepare("SELECT 1 FROM pragma_table_info('blocks') WHERE name='ssh'")?.exists([])?;
        if !has_ssh {
            conn.execute_batch("ALTER TABLE blocks ADD COLUMN ssh TEXT NOT NULL DEFAULT ''")?;
        }

        // Backfill FTS for any existing blocks not yet indexed
        conn.execute_batch("
            INSERT OR IGNORE INTO blocks_fts(rowid, id, input, cwd, ts, exit_code)
            SELECT rowid, id, input, cwd, ts, exit_code FROM blocks
            WHERE rowid NOT IN (SELECT rowid FROM blocks_fts);
        ")?;
        let store = Store(Arc::new(Mutex::new(conn)));
        store.prune_blocks()?;
        store.import_zsh_history()?;
        Ok(store)
    }

    /// Saved output can hold secrets (`cat .env`, `kubectl get secret`): it's kept for
    /// BLOCK_RETENTION_DAYS, not forever. Command history is kept, like a shell's.
    /// Runs at startup and hourly (the daemon can run for weeks).
    pub fn prune_blocks(&self) -> Result<()> {
        let cutoff = now_ms() - BLOCK_RETENTION_DAYS * 24 * 60 * 60 * 1000;
        self.0.lock().unwrap().execute("DELETE FROM blocks WHERE ts < ?1", params![cutoff])?;
        Ok(())
    }

    // ── History ──────────────────────────────────────────────────────────────

    pub fn history_add(&self, cmd: &str, ts: i64) -> Result<i64> {
        let conn = self.0.lock().unwrap();
        // Upsert: if cmd exists update ts to latest, else insert
        conn.execute(
            "INSERT INTO history(cmd, ts, source) VALUES(?1,?2,'daimon')
             ON CONFLICT(cmd) DO UPDATE SET ts = MAX(ts, excluded.ts)",
            params![cmd, ts],
        )?;
        Ok(conn.last_insert_rowid())
    }

    /// Remember that a failed command was resolved by running `fix` (bumps the count if seen
    /// before). Both are the exact command strings.
    pub fn fix_record(&self, failed: &str, fix: &str) -> Result<()> {
        let conn = self.0.lock().unwrap();
        conn.execute(
            "INSERT INTO fixes(failed, fix, count, ts) VALUES(?1,?2,1,?3)
             ON CONFLICT(failed, fix) DO UPDATE SET count = count + 1, ts = excluded.ts",
            params![failed, fix, now_ms()],
        )?;
        Ok(())
    }

    /// The fix most often applied to this exact failed command before, or None.
    pub fn fix_lookup(&self, failed: &str) -> Result<Option<String>> {
        let conn = self.0.lock().unwrap();
        Ok(conn.query_row(
            "SELECT fix FROM fixes WHERE failed=?1 ORDER BY count DESC, ts DESC LIMIT 1",
            params![failed],
            |r| r.get(0),
        ).optional()?)
    }

    pub fn history_list(&self, limit: usize) -> Result<Vec<HistoryEntry>> {
        let conn = self.0.lock().unwrap();
        let sql = if limit >= 1_000_000 {
            "SELECT id, cmd, ts, source FROM history ORDER BY ts DESC".to_string()
        } else {
            format!("SELECT id, cmd, ts, source FROM history ORDER BY ts DESC LIMIT {}", limit)
        };
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map([], |r| Ok(HistoryEntry {
            id: r.get(0)?,
            cmd: r.get(1)?,
            ts: r.get(2)?,
            source: r.get(3)?,
        }))?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// Recent `cd`/`pushd` destination paths, most-recent first, for completion.
    pub fn cd_history(&self, limit: usize) -> Result<Vec<String>> {
        let conn = self.0.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT cmd FROM history WHERE cmd LIKE 'cd %' OR cmd LIKE 'pushd %'
             ORDER BY ts DESC LIMIT ?1"
        )?;
        let rows = stmt.query_map(params![limit as i64], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<String>>>()?;
        Ok(rows)
    }

    // ── Blocks ───────────────────────────────────────────────────────────────

    pub fn block_save(&self, b: &BlockRow) -> Result<()> {
        let conn = self.0.lock().unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO blocks(id,session_id,input,cwd,ctx,ts,exit_code,output_json,ssh)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",
            params![b.id, b.session_id, b.input, b.cwd, b.ctx, b.ts, b.exit_code, b.output_json, b.ssh],
        )?;
        Ok(())
    }

    pub fn blocks_for_session(&self, session_id: &str, limit: usize) -> Result<Vec<BlockRow>> {
        let conn = self.0.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id,session_id,input,cwd,ctx,ts,exit_code,output_json,ssh
             FROM blocks WHERE session_id=?1 ORDER BY ts ASC LIMIT ?2"
        )?;
        let rows = stmt.query_map(params![session_id, limit as i64], |r| Ok(BlockRow {
            id: r.get(0)?,
            session_id: r.get(1)?,
            input: r.get(2)?,
            cwd: r.get(3)?,
            ctx: r.get(4)?,
            ts: r.get(5)?,
            exit_code: r.get(6)?,
            output_json: r.get(7)?,
            ssh: r.get(8)?,
        }))?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// Most recent N blocks across all sessions, newest first.
    pub fn blocks_recent(&self, limit: usize) -> Result<Vec<BlockRow>> {
        let conn = self.0.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id,session_id,input,cwd,ctx,ts,exit_code,output_json,ssh
             FROM blocks ORDER BY ts DESC LIMIT ?1"
        )?;
        let rows = stmt.query_map(params![limit as i64], |r| Ok(BlockRow {
            id: r.get(0)?,
            session_id: r.get(1)?,
            input: r.get(2)?,
            cwd: r.get(3)?,
            ctx: r.get(4)?,
            ts: r.get(5)?,
            exit_code: r.get(6)?,
            output_json: r.get(7)?,
            ssh: r.get(8)?,
        }))?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn blocks_delete_session(&self, session_id: &str) -> Result<()> {
        let conn = self.0.lock().unwrap();
        conn.execute("DELETE FROM blocks WHERE session_id=?1", params![session_id])?;
        Ok(())
    }

    /// Newest block's output_json for a command. When `cwd` is non-empty it's scoped to
    /// that cwd. Returns None when no block ever captured this command (history-only entry).
    pub fn block_output_latest(&self, input: &str, cwd: &str) -> Result<Option<String>> {
        let conn = self.0.lock().unwrap();
        let row = if cwd.is_empty() {
            conn.query_row(
                "SELECT output_json FROM blocks WHERE input=?1 ORDER BY ts DESC LIMIT 1",
                params![input], |r| r.get::<_, String>(0),
            )
        } else {
            conn.query_row(
                "SELECT output_json FROM blocks WHERE input=?1 AND cwd=?2 ORDER BY ts DESC LIMIT 1",
                params![input, cwd], |r| r.get::<_, String>(0),
            )
        };
        match row {
            Ok(j) => Ok(Some(j)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    /// Delete a command "everywhere": its history row (by cmd) and all matching block
    /// rows. When `cwd` is non-empty, block deletion is scoped to that cwd; otherwise
    /// every block with this input is removed. Returns rows deleted across both tables.
    pub fn command_delete(&self, input: &str, cwd: &str) -> Result<usize> {
        let conn = self.0.lock().unwrap();
        let mut n = conn.execute("DELETE FROM history WHERE cmd=?1", params![input])?;
        n += if cwd.is_empty() {
            conn.execute("DELETE FROM blocks WHERE input=?1", params![input])?
        } else {
            conn.execute("DELETE FROM blocks WHERE input=?1 AND cwd=?2", params![input, cwd])?
        };
        Ok(n)
    }

    /// FTS5 search across block inputs. Returns matching blocks newest-first.
    pub fn blocks_search(&self, query: &str, limit: usize) -> Result<Vec<BlockRow>> {
        let conn = self.0.lock().unwrap();
        // Escape special FTS5 characters and append * for prefix matching
        let q = format!("\"{}\"*", query.replace('"', "\"\""));
        let mut stmt = conn.prepare(
            "SELECT b.id, b.session_id, b.input, b.cwd, b.ctx, b.ts, b.exit_code, b.output_json, b.ssh
             FROM blocks_fts f
             JOIN blocks b ON b.id = f.id
             WHERE blocks_fts MATCH ?1
             ORDER BY b.ts DESC LIMIT ?2"
        )?;
        let rows = stmt.query_map(params![q, limit as i64], |r| Ok(BlockRow {
            id: r.get(0)?,
            session_id: r.get(1)?,
            input: r.get(2)?,
            cwd: r.get(3)?,
            ctx: r.get(4)?,
            ts: r.get(5)?,
            exit_code: r.get(6)?,
            output_json: r.get(7)?,
            ssh: r.get(8)?,
        }))?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// Simple LIKE search across history commands.
    pub fn history_search(&self, query: &str, limit: usize) -> Result<Vec<HistoryEntry>> {
        let conn = self.0.lock().unwrap();
        let pattern = format!("%{}%", query);
        let mut stmt = conn.prepare(
            "SELECT id, cmd, ts, source FROM history WHERE cmd LIKE ?1 ORDER BY ts DESC LIMIT ?2"
        )?;
        let rows = stmt.query_map(params![pattern, limit as i64], |r| Ok(HistoryEntry {
            id: r.get(0)?,
            cmd: r.get(1)?,
            ts: r.get(2)?,
            source: r.get(3)?,
        }))?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    // ── Prefs ────────────────────────────────────────────────────────────────

    pub fn pref_set(&self, key: &str, value: &str) -> Result<()> {
        let conn = self.0.lock().unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO prefs(key,value) VALUES(?1,?2)",
            params![key, value],
        )?;
        Ok(())
    }

    pub fn pref_get(&self, key: &str) -> Result<Option<String>> {
        let conn = self.0.lock().unwrap();
        let mut stmt = conn.prepare("SELECT value FROM prefs WHERE key=?1")?;
        let val = stmt.query_row(params![key], |r| r.get(0)).optional()?;
        Ok(val)
    }

    // ── zsh history import ───────────────────────────────────────────────────

    fn import_zsh_history(&self) -> Result<()> {
        // Only import once
        {
            let conn = self.0.lock().unwrap();
            let done: Option<String> = conn
                .query_row("SELECT value FROM prefs WHERE key='zsh_imported'", [], |r| r.get(0))
                .optional()?;
            if done.is_some() { return Ok(()); }
        }

        let hist_path = dirs::home_dir().map(|h| h.join(".zsh_history"));
        let path = match hist_path { Some(p) if p.exists() => p, _ => return Ok(()) };
        let raw = std::fs::read(&path)?;

        // zsh extended_history format: `: ts:elapsed;cmd\ncontinuation`
        // Plain format: just `cmd\n`
        let text = String::from_utf8_lossy(&raw);
        let conn = self.0.lock().unwrap();
        let mut stmt = conn.prepare(
            "INSERT OR IGNORE INTO history(cmd,ts,source) VALUES(?1,?2,'zsh')"
        )?;
        for line in text.lines() {
            let line = line.trim();
            if line.is_empty() { continue; }
            if let Some(rest) = line.strip_prefix(": ") {
                // `: 1700000000:0;actual command`
                if let Some(semi) = rest.find(';') {
                    let ts_part = &rest[..semi];
                    let cmd = &rest[semi + 1..];
                    if cmd.is_empty() { continue; }
                    let ts: i64 = ts_part.split(':').next()
                        .and_then(|s| s.parse().ok())
                        .unwrap_or(0);
                    // ts in zsh is unix seconds — convert to ms
                    let _ = stmt.execute(params![cmd, ts * 1000]);
                }
            } else {
                // plain entry, no timestamp — use 0
                let _ = stmt.execute(params![line, 0i64]);
            }
        }
        drop(stmt);
        conn.execute("INSERT OR REPLACE INTO prefs(key,value) VALUES('zsh_imported','1')", [])?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use rusqlite::{params, Connection, OptionalExtension};

    // Mirrors command_delete's two DELETEs against an in-memory DB (Store::open is path-bound).
    fn delete(conn: &Connection, input: &str, cwd: &str) -> usize {
        let mut n = conn.execute("DELETE FROM history WHERE cmd=?1", params![input]).unwrap();
        n += if cwd.is_empty() {
            conn.execute("DELETE FROM blocks WHERE input=?1", params![input]).unwrap()
        } else {
            conn.execute("DELETE FROM blocks WHERE input=?1 AND cwd=?2", params![input, cwd]).unwrap()
        };
        n
    }

    fn seed() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(
            "CREATE TABLE history(cmd TEXT, ts INT);
             CREATE TABLE blocks(input TEXT, cwd TEXT, ts INT, output_json TEXT);
             INSERT INTO history VALUES('ls',1);
             INSERT INTO blocks VALUES('ls','/a',1,'[1]'),('ls','/b',1,'[3]'),('pwd','/a',1,'[4]');",
        ).unwrap();
        c
    }

    // Mirrors block_output_latest: newest matching block's output, cwd-scoped when set.
    fn latest(conn: &Connection, input: &str, cwd: &str) -> Option<String> {
        let r = if cwd.is_empty() {
            conn.query_row("SELECT output_json FROM blocks WHERE input=?1 ORDER BY ts DESC LIMIT 1", params![input], |r| r.get::<_, String>(0))
        } else {
            conn.query_row("SELECT output_json FROM blocks WHERE input=?1 AND cwd=?2 ORDER BY ts DESC LIMIT 1", params![input, cwd], |r| r.get::<_, String>(0))
        };
        match r { Ok(j) => Some(j), Err(rusqlite::Error::QueryReturnedNoRows) => None, Err(e) => panic!("{e}") }
    }

    #[test]
    fn block_output_latest_picks_newest_and_scopes_cwd() {
        let c = seed();
        c.execute("INSERT INTO blocks VALUES('ls','/a',2,'[2]')", []).unwrap(); // a second, newer /a run
        assert_eq!(latest(&c, "ls", "").as_deref(), Some("[2]"));   // newest across cwds (ts=2)
        assert_eq!(latest(&c, "ls", "/b").as_deref(), Some("[3]")); // scoped to /b
        assert_eq!(latest(&c, "nope", ""), None);                   // history-only: no block
    }

    // Mirrors fix_record/fix_lookup against an in-memory DB (Store::open is path-bound).
    #[test]
    fn fixes_record_and_lookup_most_used() {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(
            "CREATE TABLE fixes(failed TEXT, fix TEXT, count INT DEFAULT 1, ts INT, PRIMARY KEY(failed,fix));",
        ).unwrap();
        let record = |failed: &str, fix: &str| c.execute(
            "INSERT INTO fixes(failed,fix,count,ts) VALUES(?1,?2,1,0)
             ON CONFLICT(failed,fix) DO UPDATE SET count=count+1",
            params![failed, fix],
        ).unwrap();
        let lookup = |failed: &str| c.query_row(
            "SELECT fix FROM fixes WHERE failed=?1 ORDER BY count DESC, ts DESC LIMIT 1",
            params![failed], |r| r.get::<_, String>(0),
        ).optional().unwrap();

        assert_eq!(lookup("git stauts"), None);
        record("git stauts", "git status");
        record("git stauts", "git stash");
        record("git stauts", "git status"); // status used twice → wins
        assert_eq!(lookup("git stauts").as_deref(), Some("git status"));
    }

    #[test]
    fn delete_cwd_scoped_keeps_other_cwds() {        let c = seed();
        let n = delete(&c, "ls", "/a"); // history row + 1 block in /a
        assert_eq!(n, 2);
        let blocks: i64 = c.query_row("SELECT COUNT(*) FROM blocks WHERE input='ls'", [], |r| r.get(0)).unwrap();
        assert_eq!(blocks, 1); // /b survives
        let hist: i64 = c.query_row("SELECT COUNT(*) FROM history", [], |r| r.get(0)).unwrap();
        assert_eq!(hist, 0);
    }

    #[test]
    fn delete_empty_cwd_removes_all_blocks() {
        let c = seed();
        let n = delete(&c, "ls", ""); // history row + both ls blocks
        assert_eq!(n, 3);
        let blocks: i64 = c.query_row("SELECT COUNT(*) FROM blocks WHERE input='ls'", [], |r| r.get(0)).unwrap();
        assert_eq!(blocks, 0);
        let other: i64 = c.query_row("SELECT COUNT(*) FROM blocks WHERE input='pwd'", [], |r| r.get(0)).unwrap();
        assert_eq!(other, 1); // unrelated command untouched
    }
}

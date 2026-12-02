use anyhow::{Context, Result};
use rusqlite::{Connection, OpenFlags};
use std::path::PathBuf;

fn db_path() -> PathBuf {
    let base = dirs::data_local_dir()
        .unwrap_or_else(|| dirs::home_dir().unwrap_or_default().join(".local/share"));
    base.join("daimon").join("daimon.db")
}

/// `daimon query "<SELECT ...>"` — run a read-only SQL query against the daimon
/// SQLite DB and print each row as a JSON object (one JSON array to stdout).
///
/// The connection is opened READ_ONLY, so any INSERT/UPDATE/DELETE/DROP fails at
/// the SQLite layer — no statement parsing needed. Intended for debugging: let an
/// AI model inspect blocks/history/prefs without being able to mutate the DB.
pub fn run(sql: Option<&str>) -> Result<()> {
    let sql = match sql {
        Some(s) if !s.trim().is_empty() => s,
        _ => {
            eprintln!("usage: daimon query \"<SELECT ...>\"");
            eprintln!("  read-only SQL over {}", db_path().display());
            eprintln!("  tables: blocks, history, prefs, blocks_fts");
            std::process::exit(1);
        }
    };

    let path = db_path();
    let conn = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .with_context(|| format!("open {} read-only", path.display()))?;

    let mut stmt = conn.prepare(sql).context("prepare query (read-only)")?;
    let cols: Vec<String> = stmt.column_names().iter().map(|c| c.to_string()).collect();
    let ncol = cols.len();

    let mut rows = stmt.query([])?;
    let mut out: Vec<serde_json::Value> = Vec::new();
    while let Some(row) = rows.next()? {
        let mut obj = serde_json::Map::with_capacity(ncol);
        for (i, name) in cols.iter().enumerate() {
            use rusqlite::types::ValueRef;
            let v = match row.get_ref(i)? {
                ValueRef::Null => serde_json::Value::Null,
                ValueRef::Integer(n) => serde_json::Value::from(n),
                ValueRef::Real(f) => serde_json::Value::from(f),
                ValueRef::Text(t) => serde_json::Value::from(String::from_utf8_lossy(t).into_owned()),
                ValueRef::Blob(b) => serde_json::Value::from(format!("<blob {} bytes>", b.len())),
            };
            obj.insert(name.clone(), v);
        }
        out.push(serde_json::Value::Object(obj));
    }

    println!("{}", serde_json::to_string_pretty(&serde_json::Value::Array(out))?);
    Ok(())
}

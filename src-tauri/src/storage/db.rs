use chrono::Utc;
use rusqlite::{params, Connection};
use serde::Serialize;
use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex};

#[derive(Debug, Clone, Serialize)]
pub struct AuditLogEntry {
    pub id: i64,
    pub timestamp: String,
    pub directive: String,
    pub route_tier: String,
    pub action_resolved: String,
    pub status: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct ConversationTurn {
    pub id: i64,
    pub timestamp: String,
    pub role: String,
    pub content: String,
}

#[derive(Debug, Clone, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutiveMemoryRecord {
    pub id: String,
    pub category: String,
    pub key: String,
    pub value: String,
    pub summary: String,
    pub confidence: String,
    pub source: String,
    pub tags_json: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone)]
pub struct AegisDb {
    conn: Arc<Mutex<Connection>>,
}

impl AegisDb {
    pub fn open_or_init(app_data_dir: &Path) -> Result<Self, String> {
        fs::create_dir_all(app_data_dir)
            .map_err(|e| format!("Failed to create app data dir: {}", e))?;

        let db_path = app_data_dir.join("aegis_memory.db");
        let conn = Connection::open(&db_path)
            .map_err(|e| format!("Failed to open aegis_memory.db: {}", e))?;

        conn.execute_batch(
            "
            CREATE TABLE IF NOT EXISTS audit_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp TEXT NOT NULL,
                directive TEXT NOT NULL,
                route_tier TEXT NOT NULL,
                action_resolved TEXT NOT NULL,
                status TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS conversation_history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp TEXT NOT NULL,
                role TEXT NOT NULL,
                content TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS executive_memory (
                id TEXT PRIMARY KEY,
                category TEXT NOT NULL,
                key_slug TEXT NOT NULL,
                value_text TEXT NOT NULL,
                summary_text TEXT NOT NULL,
                confidence TEXT NOT NULL,
                source TEXT NOT NULL,
                tags_json TEXT NOT NULL DEFAULT '[]',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_exec_mem_category ON executive_memory(category);
            ",
        )
        .map_err(|e| format!("Failed to initialize SQLite tables: {}", e))?;

        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
        })
    }

    pub fn log_audit(
        &self,
        directive: &str,
        route_tier: &str,
        action_resolved: &str,
        status: &str,
    ) -> Result<(), String> {
        let ts = Utc::now().to_rfc3339();
        let conn = self
            .conn
            .lock()
            .map_err(|_| "Failed to lock SQLite connection".to_string())?;
        conn.execute(
            "INSERT INTO audit_logs (timestamp, directive, route_tier, action_resolved, status)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![ts, directive, route_tier, action_resolved, status],
        )
        .map_err(|e| format!("SQLite log_audit failed: {}", e))?;
        Ok(())
    }

    pub fn append_message(&self, role: &str, content: &str) -> Result<(), String> {
        let ts = Utc::now().to_rfc3339();
        let conn = self
            .conn
            .lock()
            .map_err(|_| "Failed to lock SQLite connection".to_string())?;
        conn.execute(
            "INSERT INTO conversation_history (timestamp, role, content)
             VALUES (?1, ?2, ?3)",
            params![ts, role, content],
        )
        .map_err(|e| format!("SQLite append_message failed: {}", e))?;
        Ok(())
    }

    /// Retrieve the most recent `limit` conversation turns in chronological order.
    pub fn get_recent_context(&self, limit: usize) -> Result<Vec<ConversationTurn>, String> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| "Failed to lock SQLite connection".to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT id, timestamp, role, content
                 FROM conversation_history
                 ORDER BY id DESC
                 LIMIT ?1",
            )
            .map_err(|e| format!("SQLite prepare get_recent_context failed: {}", e))?;

        let rows = stmt
            .query_map(params![limit as i64], |row| {
                Ok(ConversationTurn {
                    id: row.get(0)?,
                    timestamp: row.get(1)?,
                    role: row.get(2)?,
                    content: row.get(3)?,
                })
            })
            .map_err(|e| format!("SQLite query get_recent_context failed: {}", e))?;

        let mut out = Vec::new();
        for item in rows {
            if let Ok(turn) = item {
                out.push(turn);
            }
        }
        out.reverse();
        Ok(out)
    }

    pub fn get_recent_audits(&self, limit: usize) -> Result<Vec<AuditLogEntry>, String> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| "Failed to lock SQLite connection".to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT id, timestamp, directive, route_tier, action_resolved, status
                 FROM audit_logs
                 ORDER BY id DESC
                 LIMIT ?1",
            )
            .map_err(|e| format!("SQLite prepare get_recent_audits failed: {}", e))?;

        let rows = stmt
            .query_map(params![limit as i64], |row| {
                Ok(AuditLogEntry {
                    id: row.get(0)?,
                    timestamp: row.get(1)?,
                    directive: row.get(2)?,
                    route_tier: row.get(3)?,
                    action_resolved: row.get(4)?,
                    status: row.get(5)?,
                })
            })
            .map_err(|e| format!("SQLite query get_recent_audits failed: {}", e))?;

        let mut out = Vec::new();
        for item in rows {
            if let Ok(entry) = item {
                out.push(entry);
            }
        }
        Ok(out)
    }

    pub fn clear_conversation_history(&self) -> Result<(), String> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| "Failed to lock SQLite connection".to_string())?;
        conn.execute("DELETE FROM conversation_history", [])
            .map_err(|e| format!("SQLite clear_conversation_history failed: {}", e))?;
        Ok(())
    }

    pub fn list_executive_memory(&self) -> Result<Vec<ExecutiveMemoryRecord>, String> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| "Failed to lock SQLite connection".to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT id, category, key_slug, value_text, summary_text, confidence, source, tags_json, created_at, updated_at
                 FROM executive_memory
                 ORDER BY updated_at DESC",
            )
            .map_err(|e| format!("SQLite prepare list_executive_memory failed: {}", e))?;

        let rows = stmt
            .query_map([], |row| {
                Ok(ExecutiveMemoryRecord {
                    id: row.get(0)?,
                    category: row.get(1)?,
                    key: row.get(2)?,
                    value: row.get(3)?,
                    summary: row.get(4)?,
                    confidence: row.get(5)?,
                    source: row.get(6)?,
                    tags_json: row.get(7)?,
                    created_at: row.get(8)?,
                    updated_at: row.get(9)?,
                })
            })
            .map_err(|e| format!("SQLite query list_executive_memory failed: {}", e))?;

        let mut out = Vec::new();
        for item in rows {
            if let Ok(rec) = item {
                out.push(rec);
            }
        }
        Ok(out)
    }

    pub fn upsert_executive_memory(&self, record: &ExecutiveMemoryRecord) -> Result<(), String> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| "Failed to lock SQLite connection".to_string())?;
        conn.execute(
            "INSERT INTO executive_memory (id, category, key_slug, value_text, summary_text, confidence, source, tags_json, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
             ON CONFLICT(id) DO UPDATE SET
                category = excluded.category,
                key_slug = excluded.key_slug,
                value_text = excluded.value_text,
                summary_text = excluded.summary_text,
                confidence = excluded.confidence,
                source = excluded.source,
                tags_json = excluded.tags_json,
                updated_at = excluded.updated_at",
            params![
                record.id,
                record.category,
                record.key,
                record.value,
                record.summary,
                record.confidence,
                record.source,
                record.tags_json,
                record.created_at,
                record.updated_at,
            ],
        )
        .map_err(|e| format!("SQLite upsert_executive_memory failed: {}", e))?;
        Ok(())
    }

    pub fn delete_executive_memory(&self, id: &str) -> Result<bool, String> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| "Failed to lock SQLite connection".to_string())?;
        let affected = conn
            .execute("DELETE FROM executive_memory WHERE id = ?1", params![id])
            .map_err(|e| format!("SQLite delete_executive_memory failed: {}", e))?;
        Ok(affected > 0)
    }
}

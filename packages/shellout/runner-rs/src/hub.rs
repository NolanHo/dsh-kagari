//! Read-only HTTP surface over the supervisor-plane index.
//!
//! The dashboard no longer observes controller memory: `sup_runs` is the only
//! execution record, and every endpoint reads it without contacting the
//! controller or a target.

use std::path::Path;
use std::sync::Arc;

use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

use crate::store::Store;

const RECENT_LIMIT: usize = 50;

pub struct Hub {
    pub store: Option<Arc<Store>>,
}

impl Hub {
    pub fn new(store: Option<Arc<Store>>) -> Self {
        Self { store }
    }

    async fn response(&self, path: &str, query: &str) -> (&'static str, &'static str, String) {
        match path {
            "/" => {
                return (
                    "200 OK",
                    "text/html; charset=utf-8",
                    if self.store.is_some() {
                        crate::dashboard::page().to_string()
                    } else {
                        "<!doctype html><title>Shellout hub</title><h1>Shellout hub</h1><p>History unavailable.</p><p>Live status: <a href=\"/api/stats\">API</a></p>".to_string()
                    },
                )
            }
            "/health" => return ("200 OK", "text/plain", "ok".to_string()),
            "/api/stats" | "/api/executions" | "/api/execution" => {}
            _ => return ("404 Not Found", "text/plain", "not found".to_string()),
        }
        let id = query
            .split('&')
            .find_map(|pair| pair.strip_prefix("id="))
            .map(percent_decode)
            .unwrap_or_default();
        let Some(store) = self.store.as_ref() else {
            return self.unavailable(path, &id);
        };
        match path {
            "/api/stats" => {
                let rows = store.sup_recent(1).unwrap_or_default();
                let document = json!({
                    "history": "available",
                    "historyRows": store.sup_count().unwrap_or(0),
                    "lastStartedAtMs": rows
                        .first()
                        .and_then(|row| row.get("startedAtMs"))
                        .cloned()
                        .unwrap_or(Value::Null),
                    "supRows": store.sup_count().unwrap_or(0),
                });
                ("200 OK", "application/json", document.to_string())
            }
            "/api/executions" => {
                let rows = store.sup_recent(RECENT_LIMIT).unwrap_or_default();
                let document = json!({
                    "history": "available",
                    "executions": rows,
                });
                ("200 OK", "application/json", document.to_string())
            }
            _ => match store.sup_detail(&id).ok().flatten() {
                Some(detail) => ("200 OK", "application/json", detail.to_string()),
                None => (
                    "404 Not Found",
                    "application/json",
                    json!({ "error": "unknown execution" }).to_string(),
                ),
            },
        }
    }

    fn unavailable(&self, path: &str, _id: &str) -> (&'static str, &'static str, String) {
        let document = match path {
            "/api/stats" => json!({
                "history": "unavailable",
                "historyRows": Value::Null,
                "supRows": Value::Null,
            }),
            "/api/executions" => json!({
                "history": "unavailable",
                "executions": [],
            }),
            _ => json!({ "error": "history unavailable" }),
        };
        let status = if path == "/api/execution" {
            "404 Not Found"
        } else {
            "200 OK"
        };
        (status, "application/json", document.to_string())
    }
}

/// Decode bytes, not UTF-8 slices: malformed escapes and Unicode cannot panic.
fn percent_decode(value: &str) -> String {
    fn hex(byte: u8) -> Option<u8> {
        match byte {
            b'0'..=b'9' => Some(byte - b'0'),
            b'a'..=b'f' => Some(byte - b'a' + 10),
            b'A'..=b'F' => Some(byte - b'A' + 10),
            _ => None,
        }
    }
    let bytes = value.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            if let (Some(high), Some(low)) = (hex(bytes[index + 1]), hex(bytes[index + 2])) {
                decoded.push(high * 16 + low);
                index += 3;
                continue;
            }
        }
        decoded.push(if bytes[index] == b'+' {
            b' '
        } else {
            bytes[index]
        });
        index += 1;
    }
    String::from_utf8_lossy(&decoded).into_owned()
}

pub async fn serve(address: String, hub: Arc<Hub>) -> std::io::Result<()> {
    let listener = TcpListener::bind(&address).await?;
    eprintln!("hub listening on http://{address}");
    loop {
        let (mut socket, _) = listener.accept().await?;
        let hub = Arc::clone(&hub);
        tokio::spawn(async move {
            let mut buffer = [0u8; 4096];
            let read = socket.read(&mut buffer).await.unwrap_or(0);
            let request = String::from_utf8_lossy(&buffer[..read]);
            let target = request.split_whitespace().nth(1).unwrap_or("/");
            let (path, query) = target.split_once('?').unwrap_or((target, ""));
            let (status, content_type, body) = hub.response(path, query).await;
            let response = format!("HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{body}", body.len());
            let _ = socket.write_all(response.as_bytes()).await;
            let _ = socket.shutdown().await;
        });
    }
}

pub fn open_store(path: &Path) -> Option<Arc<Store>> {
    match Store::open_read_only(path) {
        Ok(store) => Some(Arc::new(store)),
        Err(error) => {
            eprintln!("hub: cannot open {}: {error}", path.display());
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT: AtomicU64 = AtomicU64::new(0);

    fn store() -> Arc<Store> {
        let path = std::env::temp_dir().join(format!(
            "dsh-hub-test-{}-{}.sqlite",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_file(&path);
        Arc::new(Store::open(&path).unwrap())
    }

    fn row(id: &str) -> crate::store::SupRunRow {
        crate::store::SupRunRow {
            id: id.to_string(),
            host: "local".to_string(),
            host_json: "{}".to_string(),
            carrier: "sup".to_string(),
            cmd: "[\"bash\",\"-c\",\"echo hi\"]".to_string(),
            cwd: Some("/tmp".to_string()),
            root: "/var/lib/dsh-shellout".to_string(),
            pid: Some(7),
            start_ticks: Some("9".to_string()),
            out_offset: 0,
            err_offset: 0,
            started_at: 1_000,
            finished_at: None,
            state: "running".to_string(),
            exit_code: None,
            signal: None,
            timed_out: false,
            keep: false,
            stdout: String::new(),
            stderr: String::new(),
            owner: String::new(),
            job_ref: String::new(),
        }
    }

    #[tokio::test]
    async fn sup_rows_are_the_only_history_rows() {
        let store = store();
        store.save_sup_run(row("sup-1")).unwrap();
        store
            .sup_finish(
                "sup-1",
                "exited",
                Some(0),
                None,
                false,
                "hello\n",
                "",
                2_000,
            )
            .unwrap();
        let hub = Hub::new(Some(Arc::clone(&store)));

        let (status, _, body) = hub.response("/api/executions", "").await;
        assert_eq!(status, "200 OK");
        let document: Value = serde_json::from_str(&body).unwrap();
        let rows = document["executions"].as_array().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["id"], "sup-1");
        assert!(rows[0].get("stdout").is_none());

        let (status, _, body) = hub.response("/api/execution", "id=sup-1").await;
        assert_eq!(status, "200 OK");
        let detail: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(detail["state"], "exited");
        assert_eq!(detail["stdout"], "hello\n");

        let (_, _, body) = hub.response("/api/stats", "").await;
        let stats: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(stats["supRows"], 1);
    }

    #[test]
    fn query_decode_handles_unicode_and_malformed_escapes() {
        assert_eq!(percent_decode("a%2Fb%20%E4%B8%AD+%"), "a/b 中 %");
        assert_eq!(percent_decode("%中%GG"), "%中%GG");
    }
}

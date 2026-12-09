//! Read-only HTTP surface over the supervisor-plane index.
//!
//! The dashboard no longer observes controller memory: `sup_runs` is the only
//! execution record, and every endpoint reads it without contacting the
//! controller or a target.

use std::net::IpAddr;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Semaphore;

use crate::store::Store;

const RECENT_LIMIT: usize = 50;
const MAX_CONCURRENT_CONNECTIONS: usize = 64;
const MAX_REQUEST_BYTES: usize = 4096;
const REQUEST_READ_TIMEOUT: Duration = Duration::from_secs(5);
const REQUEST_WRITE_TIMEOUT: Duration = Duration::from_secs(5);
const CONTENT_SECURITY_POLICY: &str = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'";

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
        let Some(store) = self.store.as_ref().map(Arc::clone) else {
            return self.unavailable(path, &id);
        };
        let path_owned = path.to_string();
        match tokio::task::spawn_blocking(move || match path_owned.as_str() {
            "/api/stats" => {
                let rows = store.sup_recent(1).unwrap_or_default();
                let count = store.sup_count().unwrap_or(0);
                let document = json!({
                    "history": "available",
                    "historyRows": count,
                    "lastStartedAtMs": rows
                        .first()
                        .and_then(|row| row.get("startedAtMs"))
                        .cloned()
                        .unwrap_or(Value::Null),
                    "supRows": count,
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
        })
        .await
        {
            Ok(reply) => reply,
            Err(_) => (
                "500 Internal Server Error",
                "application/json",
                json!({ "error": "history query failed" }).to_string(),
            ),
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

/// Return true when a `Host` header names a loopback host (`localhost`,
/// `127.0.0.0/8`, or `[::1]`) with an optional valid TCP port.
fn is_loopback_host(raw: &str) -> bool {
    let value = raw.trim();
    if value.is_empty() {
        return false;
    }
    let host = if let Some(rest) = value.strip_prefix('[') {
        let Some((addr, after)) = rest.split_once(']') else {
            return false;
        };
        if !after.is_empty() {
            let Some(port) = after.strip_prefix(':') else {
                return false;
            };
            if port.is_empty() || port.parse::<u16>().is_err() {
                return false;
            }
        }
        addr
    } else if let Some((h, port)) = value.rsplit_once(':') {
        if port.is_empty() || port.parse::<u16>().is_err() {
            return false;
        }
        h
    } else {
        value
    };
    if host.eq_ignore_ascii_case("localhost") {
        return true;
    }
    host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback())
}

/// Guard a loopback listener against DNS rebinding via the HTTP `Host` header.
fn validate_loopback_host(request: &str) -> Result<(), (&'static str, &'static str)> {
    let mut lines = request.lines();
    let request_line = lines.next().unwrap_or("");
    let http_version = request_line.split_whitespace().nth(2).unwrap_or("");
    let mut host_value: Option<&str> = None;
    for line in lines {
        let line = line.trim_end_matches('\r');
        if line.is_empty() {
            break;
        }
        if let Some((name, value)) = line.split_once(':') {
            if name.trim().eq_ignore_ascii_case("host") {
                if host_value.is_some() {
                    return Err(("400 Bad Request", "duplicate host header"));
                }
                host_value = Some(value.trim());
            }
        }
    }
    match host_value {
        Some(host) if is_loopback_host(host) => Ok(()),
        Some(_) => Err(("403 Forbidden", "forbidden host")),
        None if http_version.eq_ignore_ascii_case("HTTP/1.0") => Ok(()),
        None => Err(("400 Bad Request", "missing host header")),
    }
}

async fn read_http_head(socket: &mut TcpStream) -> std::io::Result<Vec<u8>> {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    while buf.len() < MAX_REQUEST_BYTES {
        let limit = (MAX_REQUEST_BYTES - buf.len()).min(chunk.len());
        let n = socket.read(&mut chunk[..limit]).await?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
        if buf.windows(4).any(|w| w == b"\r\n\r\n") || buf.windows(2).any(|w| w == b"\n\n") {
            break;
        }
    }
    Ok(buf)
}

async fn write_response(
    socket: &mut TcpStream,
    status: &str,
    content_type: &str,
    body: &str,
) -> std::io::Result<()> {
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nContent-Security-Policy: {CONTENT_SECURITY_POLICY}\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    socket.write_all(response.as_bytes()).await?;
    socket.shutdown().await
}

async fn handle_connection(
    mut socket: TcpStream,
    hub: Arc<Hub>,
    loopback_only: bool,
    read_timeout: Duration,
) {
    let bytes = match tokio::time::timeout(read_timeout, read_http_head(&mut socket)).await {
        Ok(Ok(bytes)) if !bytes.is_empty() => bytes,
        Ok(Ok(_)) | Ok(Err(_)) => {
            let _ = socket.shutdown().await;
            return;
        }
        Err(_) => {
            let _ = tokio::time::timeout(
                REQUEST_WRITE_TIMEOUT,
                write_response(
                    &mut socket,
                    "408 Request Timeout",
                    "text/plain",
                    "request timeout",
                ),
            )
            .await;
            return;
        }
    };
    let request = String::from_utf8_lossy(&bytes);
    let (status, content_type, body) = if loopback_only {
        if let Err((status, message)) = validate_loopback_host(&request) {
            (status, "text/plain", message.to_string())
        } else {
            let first_line = request.lines().next().unwrap_or("");
            let target = first_line.split_whitespace().nth(1).unwrap_or("/");
            let (path, query) = target.split_once('?').unwrap_or((target, ""));
            hub.response(path, query).await
        }
    } else {
        let first_line = request.lines().next().unwrap_or("");
        let target = first_line.split_whitespace().nth(1).unwrap_or("/");
        let (path, query) = target.split_once('?').unwrap_or((target, ""));
        hub.response(path, query).await
    };
    let _ = tokio::time::timeout(
        REQUEST_WRITE_TIMEOUT,
        write_response(&mut socket, status, content_type, &body),
    )
    .await;
}

async fn serve_listener(
    listener: TcpListener,
    hub: Arc<Hub>,
    max_connections: usize,
    read_timeout: Duration,
) -> std::io::Result<()> {
    let permits = Arc::new(Semaphore::new(max_connections));
    let loopback_only = listener
        .local_addr()
        .map(|addr| addr.ip().is_loopback())
        .unwrap_or(false);
    loop {
        let (mut socket, _) = listener.accept().await?;
        let Ok(permit) = Arc::clone(&permits).try_acquire_owned() else {
            // Close excess connections immediately instead of queueing unbounded tasks.
            let _ = socket.shutdown().await;
            continue;
        };
        let hub = Arc::clone(&hub);
        tokio::spawn(async move {
            let _permit = permit;
            handle_connection(socket, hub, loopback_only, read_timeout).await;
        });
    }
}

pub async fn serve(address: String, hub: Arc<Hub>) -> std::io::Result<()> {
    let listener = TcpListener::bind(&address).await?;
    eprintln!("hub listening on http://{address}");
    serve_listener(
        listener,
        hub,
        MAX_CONCURRENT_CONNECTIONS,
        REQUEST_READ_TIMEOUT,
    )
    .await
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
#[allow(clippy::unwrap_used, clippy::expect_used)]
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
            pty: false,
        }
    }

    #[tokio::test]
    async fn sup_rows_are_the_only_history_rows() {
        let store = store();
        store.save_sup_run(row("sup-1")).unwrap();
        store
            .sup_finish(crate::store::SupFinishUpdate {
                id: "sup-1",
                state: "exited",
                exit_code: Some(0),
                signal: None,
                timed_out: false,
                stdout: "hello\n",
                stderr: "",
                finished_at: 2_000,
            })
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

    #[test]
    fn loopback_host_check_allows_loopback_and_rejects_rebinding_hosts() {
        assert!(is_loopback_host("localhost"));
        assert!(is_loopback_host("LOCALHOST:7788"));
        assert!(is_loopback_host("127.0.0.1"));
        assert!(is_loopback_host("127.0.0.1:7788"));
        assert!(is_loopback_host("[::1]"));
        assert!(is_loopback_host("[::1]:7788"));

        assert!(!is_loopback_host(""));
        assert!(!is_loopback_host("evil.com"));
        assert!(!is_loopback_host("evil.com:7788"));
        assert!(!is_loopback_host("localhost.evil.com"));
        assert!(!is_loopback_host("192.168.1.10:7788"));
        assert!(!is_loopback_host("0.0.0.0:7788"));
        assert!(!is_loopback_host("127.0.0.1:99999"));
        assert!(!is_loopback_host("::1"));
    }

    #[tokio::test]
    async fn serve_rejects_non_loopback_host_headers_on_loopback() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let hub = Arc::new(Hub::new(None));
        let server = tokio::spawn(serve_listener(listener, hub, 8, Duration::from_secs(2)));

        let send = |raw: &'static str| async move {
            let mut stream = TcpStream::connect(addr).await.unwrap();
            stream.write_all(raw.as_bytes()).await.unwrap();
            let mut out = String::new();
            stream.read_to_string(&mut out).await.unwrap();
            out
        };

        let ok = send("GET /health HTTP/1.1\r\nHost: 127.0.0.1:7788\r\n\r\n").await;
        assert!(ok.starts_with("HTTP/1.1 200 OK\r\n"), "got {ok:?}");

        let ok_localhost = send("GET /health HTTP/1.1\r\nHost: localhost\r\n\r\n").await;
        assert!(
            ok_localhost.starts_with("HTTP/1.1 200 OK\r\n"),
            "got {ok_localhost:?}"
        );

        let forbidden = send("GET /health HTTP/1.1\r\nHost: evil.example:7788\r\n\r\n").await;
        assert!(
            forbidden.starts_with("HTTP/1.1 403 Forbidden\r\n"),
            "got {forbidden:?}"
        );

        let missing = send("GET /health HTTP/1.1\r\n\r\n").await;
        assert!(
            missing.starts_with("HTTP/1.1 400 Bad Request\r\n"),
            "got {missing:?}"
        );

        server.abort();
    }

    #[tokio::test]
    async fn serve_times_out_idle_slowloris_connections() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let hub = Arc::new(Hub::new(None));
        let server = tokio::spawn(serve_listener(listener, hub, 8, Duration::from_millis(80)));

        let mut stream = TcpStream::connect(addr).await.unwrap();
        // Send an incomplete request head and stall.
        stream.write_all(b"GET /health HTTP/1.1\r\n").await.unwrap();
        let mut out = String::new();
        tokio::time::timeout(Duration::from_secs(2), stream.read_to_string(&mut out))
            .await
            .expect("idle connection should time out promptly")
            .unwrap();
        assert!(
            out.starts_with("HTTP/1.1 408 Request Timeout\r\n"),
            "got {out:?}"
        );

        server.abort();
    }

    #[tokio::test]
    async fn serve_bounds_concurrent_connections_and_closes_excess() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let hub = Arc::new(Hub::new(None));
        let server = tokio::spawn(serve_listener(listener, hub, 2, Duration::from_secs(2)));

        // Hold both permits open with idle connections.
        let held1 = TcpStream::connect(addr).await.unwrap();
        let held2 = TcpStream::connect(addr).await.unwrap();
        tokio::time::sleep(Duration::from_millis(40)).await;

        // A third connection exceeds the semaphore and is closed immediately.
        let mut excess = TcpStream::connect(addr).await.unwrap();
        let mut buf = Vec::new();
        tokio::time::timeout(Duration::from_secs(1), excess.read_to_end(&mut buf))
            .await
            .expect("excess connection should close immediately")
            .unwrap();
        assert!(buf.is_empty());

        // Dropping the held connections releases permits so subsequent requests succeed.
        drop(held1);
        drop(held2);
        tokio::time::sleep(Duration::from_millis(40)).await;

        let mut ok_stream = TcpStream::connect(addr).await.unwrap();
        ok_stream
            .write_all(b"GET /health HTTP/1.1\r\nHost: localhost\r\n\r\n")
            .await
            .unwrap();
        let mut out = String::new();
        ok_stream.read_to_string(&mut out).await.unwrap();
        assert!(out.starts_with("HTTP/1.1 200 OK\r\n"), "got {out:?}");

        server.abort();
    }

    #[tokio::test]
    async fn serve_sets_csp_and_nosniff_headers_on_html_and_api() {
        let store = store();
        store.save_sup_run(row("sup-hdr")).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let hub = Arc::new(Hub::new(Some(store)));
        let server = tokio::spawn(serve_listener(listener, hub, 8, Duration::from_secs(2)));

        for req in [
            "GET / HTTP/1.1\r\nHost: localhost\r\n\r\n",
            "GET /api/stats HTTP/1.1\r\nHost: localhost\r\n\r\n",
            "GET /api/executions HTTP/1.1\r\nHost: localhost\r\n\r\n",
        ] {
            let mut stream = TcpStream::connect(addr).await.unwrap();
            stream.write_all(req.as_bytes()).await.unwrap();
            let mut out = String::new();
            stream.read_to_string(&mut out).await.unwrap();
            assert!(out.starts_with("HTTP/1.1 200 OK\r\n"), "got {out:?}");
            assert!(
                out.contains(&format!(
                    "Content-Security-Policy: {CONTENT_SECURITY_POLICY}\r\n"
                )),
                "missing CSP header in {out:?}"
            );
            assert!(
                out.contains("X-Content-Type-Options: nosniff\r\n"),
                "missing nosniff header in {out:?}"
            );
        }

        server.abort();
    }

    #[tokio::test]
    async fn response_offloads_sqlite_reads_via_spawn_blocking_with_read_only_store() {
        let path = std::env::temp_dir().join(format!(
            "dsh-hub-ro-test-{}-{}.sqlite",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_file(&path);
        let writer = Store::open(&path).unwrap();
        writer.save_sup_run(row("sup-ro-1")).unwrap();

        let ro_store = open_store(&path).expect("read-only store should open");
        let hub = Arc::new(Hub::new(Some(ro_store)));

        let (stats, list, detail) = tokio::join!(
            hub.response("/api/stats", ""),
            hub.response("/api/executions", ""),
            hub.response("/api/execution", "id=sup-ro-1"),
        );
        assert_eq!(stats.0, "200 OK");
        assert_eq!(list.0, "200 OK");
        assert_eq!(detail.0, "200 OK");
        let parsed: Value = serde_json::from_str(&detail.2).unwrap();
        assert_eq!(parsed["id"], "sup-ro-1");
        let _ = std::fs::remove_file(&path);
    }
}

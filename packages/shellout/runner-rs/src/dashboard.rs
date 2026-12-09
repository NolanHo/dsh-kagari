//! Read-only dashboard: statistics, a recent-execution list, one execution's
//! input and captured output, plus one self-contained page.
//!
//! Bound to a private address behind the deployment's reverse proxy. It never
//! exposes environment variables: a command's environment can carry credentials,
//! while its argv and output are what an operator needs to explain a run.

/// The single-page dashboard.
///
/// Selecting a row expands its detail directly underneath that row: the row is
/// already on screen, so nothing navigates and nothing scrolls to reveal it.
/// Only one row is open at a time.
pub fn page() -> &'static str {
    include_str!("dashboard.html")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn page_escapes_quotes_and_all_interpolated_fields() {
        let html = page();
        assert!(html.contains(r#"replace(/[&<>"']/g"#));
        assert!(html.contains("'\"': '&quot;'"));
        assert!(html.contains("\"'\": '&#39;'"));

        assert!(html.contains("${esc(k)}<b>${esc(v == null ? 'unavailable' : v)}</b>"));
        assert!(html.contains(r#"<span class="badge ${esc(d.state)}">${esc(d.state)}</span>"#));
        assert!(html.contains("<span>signal <b>${esc(d.signal)}</b></span>"));
        assert!(html.contains(r#"<span class="badge ${esc(e.state)}">${esc(e.state)}</span>"#));
        assert!(html.contains(r#"data-id="${esc(e.id)}""#));
        assert!(html.contains(r#"title="${esc(commandLine(e))}">${esc(commandLine(e))}</td>"#));
        assert!(html.contains("<span>CWD ${esc(d.cwd)}</span>"));

        // Ensure no unescaped interpolations remain for dynamic fields.
        assert!(!html.contains("${d.state}"));
        assert!(!html.contains("${e.state}"));
        assert!(!html.contains("${d.signal}"));
        assert!(!html.contains("${k}"));
        assert!(!html.contains("${v == null"));
    }
}

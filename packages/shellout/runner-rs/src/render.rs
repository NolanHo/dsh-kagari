//! Line-oriented rendering of captured output (design §4.11).
//!
//! `sup read` only moves bytes; turning those bytes into something a model can
//! read is a rendering concern and lives here. The renderer is deliberately
//! pure: it takes one stream's bytes plus options, allocates its own output and
//! never records offsets, keeps files open or remembers state between calls.
//! Callers keep the stream `carry` (see [`Rendered::carry`]) and the service
//! stays responsible for headers, section ordering and the full output path
//! when it does not want to pass one in.
//!
//! # Semantics
//!
//! * **Decoding.** Bytes are decoded as UTF-8 lossily: every invalid sequence
//!   becomes `U+FFFD` in the rendered text. Decoding never changes the byte
//!   offsets the caller uses to advance through the file. A window that ends in
//!   the middle of a multi-byte character therefore renders `U+FFFD` at the seam;
//!   callers that care can cut windows on character boundaries.
//! * **Lines.** Only `\n` separates lines. A trailing `\r` before a `\n` is
//!   dropped (CRLF is normalised to `\n`); any other `\r` is preserved as an
//!   ordinary character. Rendered lines are joined with `\n` and the text has
//!   no trailing newline; the absence of a `\ No newline at EOF` marker means
//!   the source line was terminated.
//! * **Incomplete tail.** While `running`, a trailing fragment without `\n` is
//!   *retained* in [`Rendered::carry`] and not emitted — the caller prepends it
//!   to the next window. Once settled, the fragment is emitted as the last line
//!   and marked with ` \ No newline at EOF`.
//! * **Columns.** Display length is counted in [`char`]s: a tab is one column,
//!   every Unicode scalar value is one column. Lines longer than `max_cols` are
//!   cut to `max_cols` characters and suffixed with `… [+<N> cols]`, where `N`
//!   is the number of omitted characters. The suffix is not counted towards
//!   `max_cols`. Truncation is never silent.
//! * **Line budget.** At most the **last** `max_lines` lines are kept. When
//!   earlier lines were dropped, a single summary line
//!   `… <N> earlier lines omitted` is prepended; with a summary path it becomes
//!   `… <N> earlier lines omitted (full output: <path>)`. The summary is an
//!   extra line and does **not** count against `max_lines`.
//! * Zero options are valid: `max_cols = 0` keeps only the column suffix for
//!   non-empty lines, `max_lines = 0` keeps only the summary (if anything was
//!   omitted). Neither panics.
//!
//! The summary never contains a path unless the caller supplies one; the
//! service owns `<root>/jobs/<name>/<stream>` and passes it only when useful.

use std::collections::VecDeque;

/// Default per-line column budget (design §4.11).
pub const DEFAULT_MAX_COLS: usize = 512;

/// Default retained-line budget for a settled stream (design §4.11).
pub const DEFAULT_MAX_LINES: usize = 1_500;

/// Exact marker appended to a settled, unterminated final line.
pub const NO_NEWLINE_MARKER: &str = "\\ No newline at EOF";

/// Rendering options for one stream.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RenderOptions {
    /// Maximum display columns per line before `… [+N cols]` is appended.
    pub max_cols: usize,
    /// Maximum number of lines retained (the tail is kept).
    pub max_lines: usize,
    /// `true` for a progress snapshot: an incomplete trailing line is carried
    /// instead of being emitted.
    pub running: bool,
}

impl Default for RenderOptions {
    fn default() -> Self {
        Self {
            max_cols: DEFAULT_MAX_COLS,
            max_lines: DEFAULT_MAX_LINES,
            running: false,
        }
    }
}

impl RenderOptions {
    /// Options with all defaults; `running` is left `false` (settled).
    pub fn new() -> Self {
        Self::default()
    }

    /// Mark the snapshot as running (an incomplete tail is carried).
    #[allow(dead_code)]
    pub fn running(mut self) -> Self {
        self.running = true;
        self
    }
}

/// Result of rendering one stream.
///
/// `text` is the ready-to-emit body (section headers are the service's job).
/// `truncated_lines` and `truncated_cols` report what was dropped so callers
/// can log or annotate it without re-parsing `text`:
///
/// * `truncated_lines` — number of earlier lines omitted by the line budget
///   (the `N` of the summary line).
/// * `truncated_cols` — total number of display columns omitted by per-line
///   truncation, across the lines that were actually kept.
/// * `carry` — the incomplete trailing fragment retained while `running`;
///   always empty for a settled render. Feed it back prepended to the next
///   window.
///
/// The summary line is extra: it is not part of `truncated_lines`'s budget and
/// is always emitted when `truncated_lines > 0`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Rendered {
    /// Rendered lines joined by `\n`, without a trailing newline.
    pub text: String,
    /// Number of earlier lines omitted by `max_lines`.
    pub truncated_lines: usize,
    /// Total columns omitted by per-line truncation.
    pub truncated_cols: usize,
    /// Incomplete trailing fragment retained while `running`; otherwise empty.
    pub carry: String,
}

/// Render one stream with the given options and no summary path.
pub fn render(bytes: &[u8], options: RenderOptions) -> Rendered {
    render_with_path(bytes, options, None)
}

/// Render one stream.
///
/// `summary_path`, when supplied, is appended to the omitted-lines summary as
/// `(full output: <path>)`, exactly as design §4.11 shows. Passing `None`
/// leaves the summary path-free so the service can add it separately.
pub fn render_with_path(
    bytes: &[u8],
    options: RenderOptions,
    summary_path: Option<&str>,
) -> Rendered {
    let decoded = String::from_utf8_lossy(bytes);
    let decoded = decoded.as_ref();

    // Split into complete lines plus a possibly incomplete fragment. `body`
    // retains its final `\n`; `split_terminator` will not emit a phantom line
    // for it.
    let (body, fragment) = match decoded.rfind('\n') {
        Some(index) => (&decoded[..=index], Some(&decoded[index + 1..])),
        None => ("", Some(decoded)),
    };
    let fragment = fragment.filter(|fragment| !fragment.is_empty());

    let mut tail: VecDeque<TailLine<'_>> = VecDeque::new();
    let mut total_lines = 0usize;

    for raw in body.split_terminator('\n') {
        total_lines += 1;
        push_tail(
            &mut tail,
            options.max_lines,
            TailLine {
                text: strip_cr(raw),
                eof_fragment: false,
            },
        );
    }

    if let Some(fragment) = fragment {
        if options.running {
            // Retained by the caller; the fragment is not truncated here so the
            // complete line is rendered once, after the next window is joined.
            let mut rendered = Rendered {
                carry: fragment.to_string(),
                ..Rendered::default()
            };
            // Complete lines still need rendering even though the tail is
            // carried.
            render_tail(&mut rendered, tail, total_lines, options, summary_path);
            return rendered;
        }
        total_lines += 1;
        push_tail(
            &mut tail,
            options.max_lines,
            TailLine {
                text: strip_cr(fragment),
                eof_fragment: true,
            },
        );
    }

    let mut rendered = Rendered::default();
    render_tail(&mut rendered, tail, total_lines, options, summary_path);
    rendered
}

/// A kept line plus whether it was the settled, unterminated tail.
struct TailLine<'a> {
    text: &'a str,
    eof_fragment: bool,
}

fn push_tail<'a>(tail: &mut VecDeque<TailLine<'a>>, max_lines: usize, line: TailLine<'a>) {
    if max_lines == 0 {
        return;
    }
    tail.push_back(line);
    if tail.len() > max_lines {
        tail.pop_front();
    }
}

fn strip_cr(line: &str) -> &str {
    line.strip_suffix('\r').unwrap_or(line)
}

fn render_tail(
    rendered: &mut Rendered,
    tail: VecDeque<TailLine<'_>>,
    total_lines: usize,
    options: RenderOptions,
    summary_path: Option<&str>,
) {
    let omitted = total_lines.saturating_sub(tail.len());
    rendered.truncated_lines = omitted;

    let mut out = String::new();
    if omitted > 0 {
        out.push_str(&format!("… {omitted} earlier lines omitted"));
        if let Some(path) = summary_path {
            out.push_str(&format!(" (full output: {path})"));
        }
    }

    let mut first = omitted == 0;
    for line in tail {
        if !first {
            out.push('\n');
        }
        first = false;
        render_line(
            &mut out,
            line.text,
            line.eof_fragment,
            options.max_cols,
            rendered,
        );
    }
    rendered.text = out;
}

fn render_line(
    out: &mut String,
    line: &str,
    eof_fragment: bool,
    max_cols: usize,
    rendered: &mut Rendered,
) {
    let Some((cut, _)) = line.char_indices().nth(max_cols) else {
        out.push_str(line);
        if eof_fragment {
            out.push(' ');
            out.push_str(NO_NEWLINE_MARKER);
        }
        return;
    };

    let total = line.chars().count();
    let omitted_cols = total - max_cols;
    rendered.truncated_cols += omitted_cols;
    out.push_str(&line[..cut]);
    out.push_str(&format!("… [+{omitted_cols} cols]"));
    if eof_fragment {
        out.push(' ');
        out.push_str(NO_NEWLINE_MARKER);
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    fn opts(max_cols: usize, max_lines: usize, running: bool) -> RenderOptions {
        RenderOptions {
            max_cols,
            max_lines,
            running,
        }
    }

    #[test]
    fn defaults_match_the_design() {
        let options = RenderOptions::default();
        assert_eq!(options.max_cols, 512);
        assert_eq!(options.max_lines, 1_500);
        assert!(!options.running);
        assert!(RenderOptions::new().running().running);
    }

    #[test]
    fn empty_stream_renders_nothing() {
        let rendered = render(b"", RenderOptions::default());
        assert_eq!(rendered.text, "");
        assert_eq!(rendered.truncated_lines, 0);
        assert_eq!(rendered.truncated_cols, 0);
        assert_eq!(rendered.carry, "");
    }

    #[test]
    fn complete_lines_are_split_on_newlines_only() {
        let rendered = render(b"one\ntwo\n\nfour\n", RenderOptions::default());
        assert_eq!(rendered.text, "one\ntwo\n\nfour");
        assert_eq!(rendered.truncated_lines, 0);
        assert_eq!(rendered.carry, "");
    }

    #[test]
    fn crlf_is_normalised_to_lf() {
        let rendered = render(b"a\r\nb\r\n", RenderOptions::default());
        assert_eq!(rendered.text, "a\nb");
    }

    #[test]
    fn settled_fragment_gets_the_no_newline_marker() {
        let rendered = render(b"first\nsecond", RenderOptions::default());
        assert_eq!(rendered.text, "first\nsecond \\ No newline at EOF");
        assert_eq!(rendered.carry, "");

        let only_fragment = render(b"partial", RenderOptions::default());
        assert_eq!(only_fragment.text, "partial \\ No newline at EOF");
    }

    #[test]
    fn running_fragment_is_carried_not_emitted() {
        let rendered = render(b"first\nsecond", opts(512, 1_500, true));
        assert_eq!(rendered.text, "first");
        assert_eq!(rendered.carry, "second");

        let only_fragment = render(b"frag", opts(512, 1_500, true));
        assert_eq!(only_fragment.text, "");
        assert_eq!(only_fragment.carry, "frag");

        let complete = render(b"first\n", opts(512, 1_500, true));
        assert_eq!(complete.text, "first");
        assert_eq!(complete.carry, "");
    }

    #[test]
    fn long_lines_are_truncated_with_a_column_marker() {
        let rendered = render(b"abcdefgh\n", opts(5, 1_500, false));
        assert_eq!(rendered.text, "abcde… [+3 cols]");
        assert_eq!(rendered.truncated_cols, 3);

        let exact = render(b"abcde\n", opts(5, 1_500, false));
        assert_eq!(exact.text, "abcde");
        assert_eq!(exact.truncated_cols, 0);
    }

    #[test]
    fn columns_count_chars_and_tabs_not_bytes() {
        let rendered = render("aé😀bc\n".as_bytes(), opts(3, 1_500, false));
        assert_eq!(rendered.text, "aé😀… [+2 cols]");
        assert_eq!(rendered.truncated_cols, 2);

        let tabs = render(b"\t\tx\n", opts(2, 1_500, false));
        assert_eq!(tabs.text, "\t\t… [+1 cols]");
    }

    #[test]
    fn settled_fragment_is_column_truncated_before_the_eof_marker() {
        let rendered = render(b"abcdef", opts(3, 1_500, false));
        assert_eq!(rendered.text, "abc… [+3 cols] \\ No newline at EOF");
        assert_eq!(rendered.truncated_cols, 3);
    }

    #[test]
    fn running_carry_is_not_column_truncated() {
        let rendered = render(b"abcdef", opts(3, 1_500, true));
        assert_eq!(rendered.text, "");
        assert_eq!(rendered.carry, "abcdef");
        assert_eq!(rendered.truncated_cols, 0);
    }

    #[test]
    fn tail_budget_keeps_the_last_lines_and_summarises_the_rest() {
        let rendered = render(b"a\nb\nc\nd\ne\n", opts(512, 2, false));
        assert_eq!(rendered.text, "… 3 earlier lines omitted\nd\ne");
        assert_eq!(rendered.truncated_lines, 3);
    }

    #[test]
    fn summary_is_extra_and_does_not_eat_the_line_budget() {
        let rendered = render(b"a\nb\nc\n", opts(512, 1, false));
        assert_eq!(rendered.text, "… 2 earlier lines omitted\nc");
        assert_eq!(rendered.truncated_lines, 2);
    }

    #[test]
    fn zero_line_budget_keeps_only_the_summary() {
        let rendered = render(b"a\nb\nc\n", opts(512, 0, false));
        assert_eq!(rendered.text, "… 3 earlier lines omitted");
        assert_eq!(rendered.truncated_lines, 3);

        let nothing = render(b"", opts(512, 0, false));
        assert_eq!(nothing.text, "");
        assert_eq!(nothing.truncated_lines, 0);
    }

    #[test]
    fn summary_carries_the_optional_output_path() {
        let rendered = render_with_path(
            b"a\nb\nc\n",
            opts(512, 1, false),
            Some("/root/jobs/j1/stdout"),
        );
        assert_eq!(
            rendered.text,
            "… 2 earlier lines omitted (full output: /root/jobs/j1/stdout)\nc"
        );
    }

    #[test]
    fn invalid_utf8_becomes_replacement_characters() {
        let rendered = render(b"a\xffb\n", RenderOptions::default());
        assert_eq!(rendered.text, "a\u{fffd}b");

        let truncated_sequence = render(b"\xf0\x9f\x98", RenderOptions::default());
        assert_eq!(truncated_sequence.text, "\u{fffd} \\ No newline at EOF");
    }

    #[test]
    fn a_kept_fragment_counts_against_the_line_budget() {
        let rendered = render(b"a\nb\nfrag", opts(512, 2, false));
        assert_eq!(
            rendered.text,
            "… 1 earlier lines omitted\nb\nfrag \\ No newline at EOF"
        );
        assert_eq!(rendered.truncated_lines, 1);

        let running = render(b"a\nb\nfrag", opts(512, 2, true));
        assert_eq!(running.text, "a\nb");
        assert_eq!(running.carry, "frag");
        assert_eq!(running.truncated_lines, 0);
    }
}

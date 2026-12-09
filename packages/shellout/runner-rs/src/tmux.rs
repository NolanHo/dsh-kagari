//! Explicit `tmux` carrier for commands that need a terminal.
//!
//! The carrier follows the design's three constraints:
//!
//! * **Explicit environment.** The tmux server is long-lived, so a new
//!   session would otherwise inherit the environment the server started
//!   with. Sessions created here pass the baseline variables with `tmux -e`
//!   (tmux >= 3.2). Older servers get `setenv` on the session and the real
//!   window is created afterwards, so the pane is exec'd with those values.
//! * **Caller environment.** Entries supplied by the configured host are
//!   exported before the command, after the fixed baseline.
//! * **Authoritative exit status.** A wrapper writes the terminal fact to
//!   `<root>/tmux/<name>/rc` after the command finishes (`124` for the
//!   caller's deadline, `signal:<NAME>` for a terminating signal).
//! * **Byte-preserving capture.** `pipe-pane -O` appends the pane stream to
//!   `<root>/tmux/<name>/stdout.log` and is attached to a placeholder pane
//!   before the command is sent. `capture-pane` is never authoritative.
//!
//! Everything except a live session is pure string building so the command
//! shape can be unit-tested without a tmux server.

use std::collections::BTreeMap;
use std::fmt::Write as _;

/// Session names are prefixed so a run id can never collide with a human's
/// session and so `tmux attach -t dsh-<name>` is the documented takeover.
pub const SESSION_PREFIX: &str = "dsh-";

/// Structured install failure used when the target has no tmux. It is one
/// line on purpose: the tool surface prints it as the failure message.
pub const MISSING_MESSAGE: &str = "cannot run commands there: tmux is not installed; install: dnf install -y tmux (interactive commands need a terminal; no fallback carrier)";

/// A parsed `tmux -V` version.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct Version {
    pub major: u32,
    pub minor: u32,
}

/// Byte-preserving shell word quoting. Arguments cannot contain NUL.
pub fn quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

/// Parse the `tmux 3.2a` shape. Unrecognised text yields `None`, which
/// deliberately selects the older, more conservative environment path.
pub fn parse_version(text: &str) -> Option<Version> {
    let token = text.split_whitespace().nth(1)?;
    let mut parts = token.split('.');
    let major = leading_digits(parts.next()?)?;
    let minor = leading_digits(parts.next().unwrap_or("0"))?;
    Some(Version { major, minor })
}

fn leading_digits(value: &str) -> Option<u32> {
    let digits: String = value.chars().take_while(char::is_ascii_digit).collect();
    if digits.is_empty() {
        return None;
    }
    digits.parse().ok()
}

/// `tmux -e` (session environment) appeared in tmux 3.2.
pub fn supports_env_options(version: Option<Version>) -> bool {
    matches!(version, Some(version) if (version.major, version.minor) >= (3, 2))
}

/// The session name for one run id (already validated by the caller).
pub fn session_name(name: &str) -> String {
    format!("{SESSION_PREFIX}{name}")
}

/// One bounded request: prove tmux exists and learn its version.
pub fn probe_script() -> String {
    "if command -v tmux >/dev/null 2>&1; then exec tmux -V; else exit 127; fi\n".to_string()
}

/// The terminal fact the wrapper wrote.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Terminal {
    /// Integer exit status or `signal:<NAME>`; `None` when unreadable.
    pub rc: Option<String>,
    /// True when the wrapper's deadline watchdog fired.
    pub timed_out: bool,
}

/// Parse a supervisor or tmux `rc` string (`"signal:<NAME>"` or exit code).
pub fn parse_rc(rc: Option<&str>) -> (Option<i32>, Option<String>) {
    match rc {
        None => (None, None),
        Some(value) => match value.strip_prefix("signal:") {
            Some(name) => (None, Some(name.to_string())),
            None => (value.parse::<i32>().ok(), None),
        },
    }
}

/// Split the wrapper's rc into the result fields the tool surface consumes.
pub fn terminal_status(terminal: &Terminal) -> (Option<i32>, Option<String>) {
    parse_rc(terminal.rc.as_deref())
}

/// Parse the metadata printed by [`wait_script`].
pub fn parse_state(stdout: &str) -> Option<Terminal> {
    let mut rc = None;
    let mut timed_out = false;
    for line in stdout.lines() {
        let Some((key, value)) = line.split_once('\t') else {
            continue;
        };
        match key {
            "rc" => {
                let value = value.trim();
                rc = (!value.is_empty() && value != "-").then(|| value.to_string());
            }
            "timed_out" => timed_out = value.trim() == "1",
            _ => {}
        }
    }
    Some(Terminal { rc, timed_out })
}

/// Build everything up to (and including) delivering the command line to the
/// pane. `root` is a shell expression, `cwd` a shell word.
///
/// The sequence is fixed by design §4.2: placeholder pane -> `pipe-pane` ->
/// `send-keys`, so no command byte can precede the capture pipe.
pub fn prepare_script(
    root: &str,
    name: &str,
    cwd: &str,
    timeout_ms: u64,
    version: Option<Version>,
    args: &[String],
    caller_environment: &BTreeMap<String, String>,
) -> String {
    let session = session_name(name);
    let seconds = timeout_ms.saturating_add(999) / 1000;
    let suffix: String = args.iter().map(|arg| format!(" {}", quote(arg))).collect();
    let mut script = String::new();

    // Assignment and quoting: `root` stays a shell expression so local and
    // ssh targets share one script shape.
    let _ = writeln!(script, "set -eu");
    let _ = writeln!(script, "root={root}");
    let _ = writeln!(script, "dir=\"$root/tmux/{name}\"");
    let _ = writeln!(script, "session={}", quote(&session));
    let _ = writeln!(script, "cd {}", quote(cwd));
    let _ = writeln!(script, "cwd=$(pwd)");
    // A recycled run id must not inherit a previous session's state.
    let _ = writeln!(
        script,
        "tmux kill-session -t \"$session\" >/dev/null 2>&1 || true"
    );
    let _ = writeln!(script, "rm -rf \"$dir\"");
    let _ = writeln!(script, "mkdir -p \"$dir\"");
    let _ = writeln!(script, "chmod 700 \"$dir\"");

    // The pane runs a placeholder that never prompts and keeps the terminal
    // free of echoed input, then reads the numeric deadline from `send-keys`
    // and execs `$dir/wrapper` directly without re-evaluating `$dir` in a shell.
    let pane = "#!/bin/sh\n\
                case $0 in */*) dir=${0%/*} ;; *) dir=. ;; esac\n\
                stty -echo -onlcr 2>/dev/null || true\n\
                : > \"$dir/ready\"\n\
                IFS= read -r limit || exit 1\n\
                exec \"$dir/wrapper\" \"$limit\"\n";
    let _ = writeln!(script, "cat > \"$dir/pane\" <<'DSH_TMUX_PANE'");
    script.push_str(pane);
    let _ = writeln!(script, "DSH_TMUX_PANE");
    let _ = writeln!(script, "chmod 700 \"$dir/pane\"");

    // The wrapper owns the exit status and process-group teardown. It never
    // `exec`s the command so it can write `rc` afterwards and clean up the
    // child's process group on signal or deadline.
    let wrapper = "#!/bin/sh\n\
                   case $0 in */*) dir=${0%/*} ;; *) dir=. ;; esac\n\
                   rc=$dir/rc\n\
                   tmp=$dir/rc.tmp.$$\n\
                   write_rc() {\n\
                     printf '%s\\n' \"$1\" >\"$tmp\" 2>/dev/null && mv -f \"$tmp\" \"$rc\" 2>/dev/null\n\
                   }\n\
                   child=\n\
                   watch=\n\
                   kill_child() {\n\
                     sig=$1\n\
                     [ -n \"$child\" ] || return 0\n\
                     kill -\"$sig\" -\"$child\" 2>/dev/null || kill -\"$sig\" \"$child\" 2>/dev/null || true\n\
                   }\n\
                   on_signal() {\n\
                     sig=$1\n\
                     code=$2\n\
                     trap '' HUP TERM INT\n\
                     if [ -n \"$watch\" ]; then\n\
                       kill -TERM \"$watch\" 2>/dev/null || true\n\
                     fi\n\
                     kill_child TERM\n\
                     write_rc \"signal:$sig\"\n\
                     if [ -n \"$child\" ] && (kill -0 -\"$child\" 2>/dev/null || kill -0 \"$child\" 2>/dev/null); then\n\
                       sleep 1 2>/dev/null || true\n\
                       kill_child KILL\n\
                     fi\n\
                     exit \"$code\"\n\
                   }\n\
                   trap 'on_signal HUP 129' HUP\n\
                   trap 'on_signal TERM 143' TERM\n\
                   trap 'on_signal INT 130' INT\n\
                   limit=${1:-0}\n\
                   set -m 2>/dev/null || true\n\
                   \"$dir/launch\" </dev/tty >/dev/tty 2>&1 &\n\
                   child=$!\n\
                   set +m 2>/dev/null || true\n\
                   if [ \"$limit\" -gt 0 ] 2>/dev/null; then\n\
                     (\n\
                       sleep \"$limit\"\n\
                       : >\"$dir/timed_out\" 2>/dev/null\n\
                       kill -TERM -\"$child\" 2>/dev/null || kill -TERM \"$child\" 2>/dev/null || true\n\
                       sleep 1 2>/dev/null || true\n\
                       kill -KILL -\"$child\" 2>/dev/null || kill -KILL \"$child\" 2>/dev/null || true\n\
                     ) &\n\
                     watch=$!\n\
                   fi\n\
                   wait \"$child\"\n\
                   code=$?\n\
                   if [ -n \"$watch\" ]; then\n\
                     kill \"$watch\" 2>/dev/null || true\n\
                     wait \"$watch\" 2>/dev/null || true\n\
                   fi\n\
                   if [ -f \"$dir/timed_out\" ]; then\n\
                     code=124\n\
                   fi\n\
                   write_rc \"$code\"\n\
                   exit \"$code\"\n";
    let _ = writeln!(script, "cat > \"$dir/wrapper\" <<'DSH_TMUX_WRAPPER'");
    script.push_str(wrapper);
    let _ = writeln!(script, "DSH_TMUX_WRAPPER");
    let _ = writeln!(script, "chmod 700 \"$dir/wrapper\"");

    // The launch script resolves `$dir` from its own `$0` at runtime so no
    // metacharacter in `host.root` or `$HOME` is ever re-parsed as shell code.
    let _ = writeln!(script, "printf '%s\\n' '#!/bin/sh' > \"$dir/launch\"");
    let _ = writeln!(
        script,
        "printf '%s\\n' 'case $0 in */*) dir=${{0%/*}} ;; *) dir=. ;; esac' >> \"$dir/launch\""
    );
    for (key, value) in caller_environment {
        let _ = writeln!(
            script,
            "printf '%s\\n' {} >> \"$dir/launch\"",
            quote(&format!("export {key}={}", quote(value)))
        );
    }
    let _ = writeln!(
        script,
        "printf '%s\\n' {} >> \"$dir/launch\"",
        quote(&format!("exec \"$dir/cmd\"{suffix}"))
    );
    let _ = writeln!(script, "chmod 700 \"$dir/launch\"");

    // stdin is the command bytes, exactly like `sup start`.
    let _ = writeln!(script, "cat > \"$dir/cmd\"");
    let _ = writeln!(script, "chmod 700 \"$dir/cmd\"");
    // Single-quote `$dir` once before handing any shell command string to tmux
    // (`new-session`, `new-window`, and `pipe-pane` execute via `$SHELL -c`).
    let _ = writeln!(
        script,
        "qdir=$(printf '%s' \"$dir\" | sed \"s/'/'\\\\\\\\''/g\")"
    );

    if supports_env_options(version) {
        let _ = writeln!(
            script,
            "win=$(tmux new-session -d -P -F '#{{window_index}}' -s \"$session\" -c \"$cwd\" \\"
        );
        for (key, value) in environment(&session) {
            let _ = writeln!(script, "  -e \"{key}={value}\" \\");
        }
        let _ = writeln!(script, "  \"'$qdir/pane'\")");
    } else {
        let _ = writeln!(
            script,
            "base=$(tmux new-session -d -P -F '#{{window_index}}' -s \"$session\" -c \"$cwd\" \"'$qdir/pane'\")"
        );
        // Set the session environment before the pane that will run the
        // command exists; new windows inherit the session environment.
        for (key, value) in environment(&session) {
            let _ = writeln!(script, "tmux setenv -t \"$session\" {key} \"{value}\"");
        }
        let _ = writeln!(
            script,
            "win=$(tmux new-window -d -P -F '#{{window_index}}' -t \"$session\" -c \"$cwd\" \"'$qdir/pane'\")"
        );
        let _ = writeln!(script, "tmux kill-window -t \"$session:$base\"");
    }

    // Capture first: `-O` records only output produced after the pipe opens,
    // and the placeholder has produced nothing yet. `remain-on-exit` keeps
    // the pane (and its pipe) alive until the service has read the log, so
    // the final bytes cannot be lost to pane teardown.
    let _ = writeln!(script, "tmux set-option -t \"$session\" remain-on-exit on");
    let _ = writeln!(script, "target=\"$session:$win.0\"");
    let _ = writeln!(
        script,
        "tmux set-option -w -t \"$target\" remain-on-exit on"
    );
    let _ = writeln!(
        script,
        "tmux pipe-pane -O -t \"$target\" \"cat >> '$qdir/stdout.log'\""
    );
    // Wait for the pane to drain its own start-up and disable echo before the
    // deadline is typed. Without this marker a loaded host can capture the
    // typed line itself in the pipe log.
    let _ = writeln!(script, "i=0");
    let _ = writeln!(script, "while [ ! -f \"$dir/ready\" ]; do");
    let _ = writeln!(script, "  i=$((i + 1))");
    let _ = writeln!(script, "  if [ \"$i\" -gt 200 ]; then exit 3; fi");
    let _ = writeln!(script, "  sleep 0.01 2>/dev/null || sleep 1");
    let _ = writeln!(script, "done");
    let _ = writeln!(script, "tmux send-keys -t \"$target\" -l \"{seconds}\"");
    let _ = writeln!(script, "tmux send-keys -t \"$target\" Enter");
    script
}

/// Baseline variables mirrored from the `sup` carrier. Values are expanded by
/// the target shell (and passed as single arguments to tmux), so they are
/// never re-parsed.
fn environment(session: &str) -> [(&'static str, String); 9] {
    [
        ("PATH", "$PATH".to_string()),
        ("HOME", "$HOME".to_string()),
        ("LANG", "C.UTF-8".to_string()),
        ("LC_ALL", "C.UTF-8".to_string()),
        ("NO_COLOR", "1".to_string()),
        ("PAGER", "cat".to_string()),
        ("GIT_PAGER", "cat".to_string()),
        // Session name is `dsh-<run id>`; strip the prefix for parity with
        // `sup`'s DSH_JOB_ID.
        (
            "DSH_JOB_ID",
            session.trim_start_matches(SESSION_PREFIX).to_string(),
        ),
        ("DSH_SHELLOUT_ROOT", "$root".to_string()),
    ]
}

/// Wait for the wrapper's rc file, then print it as tab-separated metadata.
/// Exits 3 when the bound elapses, which the service maps to a read failure.
pub fn wait_script(root: &str, name: &str, wait_ms: u64) -> String {
    let ticks = wait_ms.saturating_div(50).max(1);
    let mut script = String::new();
    let _ = writeln!(script, "dir={root}/tmux/{name}");
    let _ = writeln!(script, "i=0");
    let _ = writeln!(script, "while [ ! -f \"$dir/rc\" ]; do");
    let _ = writeln!(script, "  i=$((i + 1))");
    let _ = writeln!(script, "  if [ \"$i\" -gt {ticks} ]; then exit 3; fi");
    let _ = writeln!(script, "  sleep 0.05 2>/dev/null || sleep 1");
    let _ = writeln!(script, "done");
    // The pane can still be draining its final bytes through tmux's pipe.
    let _ = writeln!(script, "sleep 0.2 2>/dev/null || true");
    let _ = writeln!(
        script,
        "printf 'rc\\t%s\\n' \"$(cat \"$dir/rc\" 2>/dev/null)\""
    );
    let _ = writeln!(
        script,
        "if [ -f \"$dir/timed_out\" ]; then printf 'timed_out\\t1\\n'; else printf 'timed_out\\t0\\n'; fi"
    );
    script
}

/// Emit at most `cap + 1` trailing bytes of the pipe log. `tail` is used when
/// present so a huge log cannot exhaust the service; `cat` is the fallback.
pub fn read_log_script(root: &str, name: &str, cap: usize) -> String {
    let limit = cap.saturating_add(1);
    let mut script = String::new();
    let _ = writeln!(script, "dir={root}/tmux/{name}");
    let _ = writeln!(script, "log=\"$dir/stdout.log\"");
    let _ = writeln!(script, "if [ ! -f \"$log\" ]; then exit 0; fi");
    let _ = writeln!(script, "if command -v tail >/dev/null 2>&1; then");
    let _ = writeln!(
        script,
        "  tail -c {limit} \"$log\" 2>/dev/null || cat \"$log\""
    );
    let _ = writeln!(script, "else");
    let _ = writeln!(script, "  cat \"$log\"");
    let _ = writeln!(script, "fi");
    script
}

/// Terminate the carrier. Missing (already exited) sessions are not errors:
/// a kill request after normal completion still means "no live run".
pub fn kill_script(name: &str) -> String {
    format!(
        "tmux kill-session -t {} >/dev/null 2>&1 || true\n",
        quote(&session_name(name))
    )
}

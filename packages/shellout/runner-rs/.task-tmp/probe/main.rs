struct ExitFacts { code: Option<i32>, signal: Option<i32> }
fn try_wait_no_reap(pid: i32) -> std::io::Result<Option<ExitFacts>> {
    let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
    let result = unsafe { libc::waitid(libc::P_PID, pid as libc::id_t, &mut info, libc::WEXITED | libc::WNOWAIT | libc::WNOHANG) };
    if result != 0 { return Err(std::io::Error::last_os_error()); }
    if unsafe { info.si_pid() } == 0 { return Ok(None); }
    Ok(Some(match info.si_code {
        libc::CLD_EXITED => ExitFacts { code: Some(unsafe { info.si_status() }), signal: None },
        _ => ExitFacts { code: None, signal: Some(unsafe { info.si_status() }) },
    }))
}
fn main() {
    for cmd in ["exit 5", "kill -TERM $$"] {
        let mut child = std::process::Command::new("/bin/sh").arg("-c").arg(cmd).spawn().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(100));
        let pid = child.id() as i32;
        let facts = try_wait_no_reap(pid).unwrap().unwrap();
        println!("{cmd}: code={:?} signal={:?} unreaped-proc={}", facts.code, facts.signal, std::path::Path::new(&format!("/proc/{pid}")).exists());
        let status = child.wait().unwrap();
        println!("  wait: code={:?} signal={:?} group-alive={}", status.code(), std::os::unix::process::ExitStatusExt::signal(&status), unsafe { libc::kill(-pid, 0) } == 0);
    }
}

//! `dsh-runner-sup` entry point.
//!
//! The implementation lives in [`sup`]; this file exists so the supervisor can
//! be built as its own binary without pulling in the controller/server modules of
//! `dsh-shellout-runner`.

mod sup;

use std::ffi::OsString;

fn main() {
    let args: Vec<OsString> = std::env::args_os().skip(1).collect();
    std::process::exit(sup::run(args));
}

//! A one-line-per-event log in `%TEMP%`, so a silent or failed run still
//! leaves a trace: the executable is a GUI program with no console.

use std::fs::OpenOptions;
use std::io::Write;
use std::path::PathBuf;

fn path() -> PathBuf {
    // ESP_SETUP_LOG is an escape hatch for support and for scripted runs on
    // machines where %TEMP% is not writable.
    if let Some(path) = std::env::var_os("ESP_SETUP_LOG") {
        return PathBuf::from(path);
    }
    std::env::temp_dir().join("ESP-setup.log")
}

pub fn reset() {
    let _ = std::fs::write(path(), "");
}

pub fn write(line: &str) {
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path()) {
        let _ = writeln!(file, "{line}");
    }
}

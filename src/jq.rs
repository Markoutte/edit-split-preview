//! Local `jq` integration for JSON documents.
//!
//! The filter runs on the user's machine through the `jq` executable. If it is
//! missing, the caller gets an install command for the current platform.

use std::io::{Read, Write};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const MAX_OUTPUT: usize = 2 * 1024 * 1024;
const TIMEOUT: Duration = Duration::from_secs(5);

pub struct JqResult {
    pub ok: bool,
    pub output: String,
    pub error: String,
    pub missing: bool,
    pub install: String,
}

#[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
fn has_command(name: &str) -> bool {
    if let Some(path) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path) {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return true;
            }
        }
    }
    false
}

pub fn install_command() -> String {
    #[cfg(target_os = "windows")]
    {
        "winget install jqlang.jq".to_string()
    }
    #[cfg(target_os = "macos")]
    {
        "brew install jq".to_string()
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        if has_command("apt") || has_command("apt-get") {
            "sudo apt install jq".to_string()
        } else if has_command("dnf") {
            "sudo dnf install jq".to_string()
        } else if has_command("yum") {
            "sudo yum install jq".to_string()
        } else if has_command("pacman") {
            "sudo pacman -S jq".to_string()
        } else if has_command("zypper") {
            "sudo zypper install jq".to_string()
        } else if has_command("apk") {
            "sudo apk add jq".to_string()
        } else {
            "install jq with your package manager".to_string()
        }
    }
}

fn missing_result() -> JqResult {
    JqResult {
        ok: false,
        output: String::new(),
        error: format!(
            "jq is not installed. Install it with: {}\nOr download it from https://jqlang.org/download/",
            install_command()
        ),
        missing: true,
        install: install_command(),
    }
}

fn truncate(mut text: String) -> String {
    if text.len() > MAX_OUTPUT {
        text.truncate(MAX_OUTPUT);
        text.push_str("\n\n[output truncated]");
    }
    text
}

fn jq_program() -> std::path::PathBuf {
    #[cfg(target_os = "macos")]
    {
        for path in ["/opt/homebrew/bin/jq", "/usr/local/bin/jq", "/usr/bin/jq"] {
            let candidate = std::path::PathBuf::from(path);
            if candidate.is_file() {
                return candidate;
            }
        }
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        for path in ["/usr/bin/jq", "/usr/local/bin/jq", "/snap/bin/jq"] {
            let candidate = std::path::PathBuf::from(path);
            if candidate.is_file() {
                return candidate;
            }
        }
    }
    std::path::PathBuf::from("jq")
}

pub fn run(text: &str, filter: &str) -> JqResult {
    let filter = if filter.trim().is_empty() {
        "."
    } else {
        filter.trim()
    };
    let mut command = Command::new(jq_program());
    command
        .arg("--")
        .arg(filter)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return missing_result();
        }
        Err(error) => {
            return JqResult {
                ok: false,
                output: String::new(),
                error: format!("Could not start jq: {error}"),
                missing: false,
                install: install_command(),
            };
        }
    };

    let stdin = child.stdin.take();
    let input = text.to_string();
    let in_handle = std::thread::spawn(move || {
        if let Some(mut stdin) = stdin {
            let _ = stdin.write_all(input.as_bytes());
        }
    });

    let stdout = child.stdout.take().expect("jq stdout pipe");
    let stderr = child.stderr.take().expect("jq stderr pipe");
    let out_handle = std::thread::spawn(move || {
        let mut stdout = stdout;
        let mut buffer = Vec::new();
        let _ = stdout.read_to_end(&mut buffer);
        buffer
    });
    let err_handle = std::thread::spawn(move || {
        let mut stderr = stderr;
        let mut buffer = Vec::new();
        let _ = stderr.read_to_end(&mut buffer);
        buffer
    });

    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if started.elapsed() > TIMEOUT {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = in_handle.join();
                    let _ = out_handle.join();
                    let _ = err_handle.join();
                    return JqResult {
                        ok: false,
                        output: String::new(),
                        error: format!("jq did not finish within {} seconds", TIMEOUT.as_secs()),
                        missing: false,
                        install: install_command(),
                    };
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = in_handle.join();
                let _ = out_handle.join();
                let _ = err_handle.join();
                return JqResult {
                    ok: false,
                    output: String::new(),
                    error: format!("Could not wait for jq: {error}"),
                    missing: false,
                    install: install_command(),
                };
            }
        }
    };

    let _ = in_handle.join();
    let stdout =
        truncate(String::from_utf8_lossy(&out_handle.join().unwrap_or_default()).into_owned());
    let stderr =
        truncate(String::from_utf8_lossy(&err_handle.join().unwrap_or_default()).into_owned());
    if status.success() {
        JqResult {
            ok: true,
            output: stdout,
            error: String::new(),
            missing: false,
            install: install_command(),
        }
    } else {
        JqResult {
            ok: false,
            output: stdout,
            error: if stderr.trim().is_empty() {
                "jq failed".to_string()
            } else {
                stderr
            },
            missing: false,
            install: install_command(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filters_json_when_jq_is_available() {
        let result = run(r#"{"a":1,"b":2}"#, ".a");
        if result.missing {
            return;
        }
        assert!(result.ok, "jq failed: {}", result.error);
        assert_eq!(result.output.trim(), "1");
    }

    #[test]
    fn reports_jq_errors() {
        let result = run("{}", ".[");
        if result.missing {
            return;
        }
        assert!(!result.ok);
        assert!(!result.error.is_empty());
    }
}

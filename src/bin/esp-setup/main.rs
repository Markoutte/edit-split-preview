//! The ESP setup and uninstaller executable.
//!
//! `mkinstaller` appends a manifest and an LZ4-compressed payload to this
//! binary. Without a payload the same file is the uninstaller that the setup
//! copies into the install folder as `uninstall.exe`; uninstall mode is picked
//! by `--uninstall` or by that file name.
//!
//! Usage:
//!   esp-setup.exe [--silent] [--dir FOLDER] [--desktop-shortcut]
//!                 [--no-shortcuts] [--no-associations] [--files-only]
//!   uninstall.exe --uninstall [--silent] [--dir FOLDER]
//!
//! `--files-only` copies the payload without shortcuts, file associations or
//! an uninstall entry; it is meant for portable installs and for exercising
//! the payload where those are not wanted.
#![windows_subsystem = "windows"]

#[cfg(windows)]
#[allow(dead_code)] // the packing half of these two modules lives in mkinstaller
mod archive;
#[cfg(windows)]
mod install;
#[cfg(windows)]
mod log;
#[cfg(windows)]
#[allow(dead_code)]
mod lz4;
#[cfg(windows)]
mod ui;
#[cfg(windows)]
mod winshell;

use std::process::ExitCode;

#[cfg(windows)]
use std::path::{Path, PathBuf};

fn main() -> ExitCode {
    #[cfg(windows)]
    {
        windows_main()
    }
    #[cfg(not(windows))]
    {
        eprintln!("the ESP setup is a Windows program; build it on Windows");
        ExitCode::FAILURE
    }
}

#[cfg(windows)]
fn windows_main() -> ExitCode {
    log::reset();
    let args = Args::parse();
    log::write(&format!(
        "ESP setup {}: {}",
        env!("CARGO_PKG_VERSION"),
        std::env::args().skip(1).collect::<Vec<_>>().join(" ")
    ));

    unsafe {
        let _ = windows::Win32::System::Com::CoInitializeEx(
            None,
            windows::Win32::System::Com::COINIT_APARTMENTTHREADED,
        );
    }

    let uninstalling = is_uninstall(&args);
    let outcome = if uninstalling {
        uninstall(&args)
    } else {
        install(&args)
    };
    let code = match outcome {
        Ok(code) => code,
        Err(message) => {
            log::write(&format!("error: {message}"));
            if !args.silent {
                ui::error(
                    if uninstalling {
                        "The ESP uninstaller could not finish"
                    } else {
                        "ESP could not be installed"
                    },
                    &message,
                );
            }
            ExitCode::FAILURE
        }
    };

    unsafe {
        windows::Win32::System::Com::CoUninitialize();
    }
    code
}

#[cfg(windows)]
#[derive(Default)]
struct Args {
    silent: bool,
    dir: Option<PathBuf>,
    desktop_shortcut: bool,
    no_shortcuts: bool,
    no_associations: bool,
    files_only: bool,
    uninstall: bool,
    from_temp: bool,
}

#[cfg(windows)]
impl Args {
    fn parse() -> Args {
        let mut args = Args::default();
        let mut items = std::env::args().skip(1);
        while let Some(item) = items.next() {
            match item.to_ascii_lowercase().as_str() {
                "/s" | "-s" | "--silent" => args.silent = true,
                "--uninstall" => args.uninstall = true,
                "--from-temp" => args.from_temp = true,
                "--desktop-shortcut" => args.desktop_shortcut = true,
                "--no-shortcuts" => args.no_shortcuts = true,
                "--no-associations" => args.no_associations = true,
                "--files-only" => args.files_only = true,
                "/d" | "-d" | "--dir" => {
                    if let Some(value) = items.next() {
                        args.dir = Some(PathBuf::from(value));
                    }
                }
                other => {
                    // `/D=FOLDER` and `--dir=FOLDER` keep their original case.
                    if let Some(value) = other
                        .strip_prefix("/d=")
                        .or_else(|| other.strip_prefix("--dir="))
                    {
                        let offset = item.len() - value.len();
                        args.dir = Some(PathBuf::from(&item[offset..]));
                    }
                }
            }
        }
        args
    }
}

#[cfg(windows)]
fn is_uninstall(args: &Args) -> bool {
    if args.uninstall {
        return true;
    }
    std::env::current_exe()
        .ok()
        .and_then(|path| {
            path.file_name()
                .map(|name| name.to_string_lossy().to_ascii_lowercase())
        })
        .is_some_and(|name| name == "uninstall.exe")
}

#[cfg(windows)]
fn install(args: &Args) -> Result<ExitCode, String> {
    let exe =
        std::env::current_exe().map_err(|error| format!("cannot find the setup file: {error}"))?;
    let archive = archive::read(&exe).map_err(|error| {
        format!("{error}\n\nThe setup file is damaged or incomplete. Download the setup again.")
    })?;
    if archive.payload.is_empty() || archive.manifest.entries.is_empty() {
        return Err("this file does not contain an ESP installation payload.".to_string());
    }

    let mut dir = args
        .dir
        .clone()
        .unwrap_or_else(winshell::default_install_dir);
    let mut desktop_shortcut = args.desktop_shortcut;
    if !args.silent {
        loop {
            match ui::ask_install(&archive.manifest, &dir, &mut desktop_shortcut) {
                ui::Choice::Install => break,
                ui::Choice::ChangeFolder => {
                    if let Some(picked) = ui::pick_folder(&dir) {
                        dir = picked;
                    }
                }
                ui::Choice::Cancel => {
                    log::write("cancelled by the user");
                    return Ok(ExitCode::from(2));
                }
            }
        }
    }

    let webview2_missing = winshell::webview2_missing();
    loop {
        let options = install::Options {
            dir: dir.clone(),
            shortcuts: !args.no_shortcuts && !args.files_only,
            desktop_shortcut: desktop_shortcut && !args.no_shortcuts && !args.files_only,
            associations: !args.no_associations && !args.files_only,
            uninstall_entry: !args.files_only,
        };
        log::write(&format!(
            "installing {} {} into {} (shortcuts: {}, associations: {})",
            archive.manifest.app_name,
            archive.manifest.version,
            dir.display(),
            options.shortcuts,
            options.associations
        ));

        match install::install(&archive.manifest, &archive.payload, &options) {
            Ok(()) => break,
            Err(message) => {
                if args.silent {
                    return Err(message);
                }
                log::write(&format!("install failed: {message}"));
                // A folder Windows will not let us use should not be a dead
                // end: offer another one and try again.
                match ui::install_failed(&message) {
                    ui::Retry::ChangeFolder => match ui::pick_folder(&dir) {
                        Some(picked) => {
                            dir = picked;
                            continue;
                        }
                        None => return Ok(ExitCode::FAILURE),
                    },
                    ui::Retry::Close => return Ok(ExitCode::FAILURE),
                }
            }
        }
    }
    log::write("installed");

    if !args.silent && ui::ask_launch(&archive.manifest, &dir, webview2_missing) {
        winshell::launch(&dir.join(&archive.manifest.exe_name));
    }
    Ok(ExitCode::SUCCESS)
}

#[cfg(windows)]
fn uninstall(args: &Args) -> Result<ExitCode, String> {
    let exe = std::env::current_exe()
        .map_err(|error| format!("cannot find the uninstaller: {error}"))?;
    let archive = archive::read(&exe).map_err(|error| {
        format!("{error}\n\nThe uninstaller is damaged. Install ESP again and try once more.")
    })?;
    if !args.from_temp && args.dir.is_none() && !archive.payload.is_empty() {
        return Err("the setup file cannot uninstall ESP on its own. Run the uninstaller in \
the install folder, or pass --dir with the folder to remove."
            .to_string());
    }
    let manifest = archive.manifest;

    if args.from_temp {
        let dir = args
            .dir
            .clone()
            .ok_or("the uninstaller was started without an install folder.")?;
        uninstall_at(&manifest, &dir)?;
        log::write(&format!("removed {}", dir.display()));
        if !args.silent {
            ui::removed(&manifest, &dir);
        }
        // This copy runs from %TEMP%; schedule it, then its folder, away
        // instead of leaving them behind.
        let _ = winshell::delete_on_reboot(&exe);
        if let Some(folder) = exe.parent() {
            let _ = winshell::delete_on_reboot(folder);
        }
        return Ok(ExitCode::SUCCESS);
    }

    let dir = args
        .dir
        .clone()
        .or_else(|| exe.parent().map(Path::to_path_buf))
        .ok_or("cannot work out the install folder.")?;
    if !args.silent && !ui::ask_uninstall(&manifest, &dir) {
        log::write("cancelled by the user");
        return Ok(ExitCode::from(2));
    }

    if args.silent {
        // A scripted uninstall has to be finished when the command returns, so
        // delete in place. Windows keeps this image locked; `uninstall` then
        // schedules it and the empty folder for the next boot.
        uninstall_at(&manifest, &dir)?;
        log::write(&format!("removed {}", dir.display()));
        return Ok(ExitCode::SUCCESS);
    }

    // GUI run: work from a copy in %TEMP% so the install folder, including
    // this executable, can be deleted while the process still runs. The copy
    // uses one fixed folder, so repeated uninstalls do not pile up.
    let temporary = std::env::temp_dir().join("ESP-uninstall");
    std::fs::create_dir_all(&temporary)
        .map_err(|error| format!("cannot create {}: {error}", temporary.display()))?;
    let copy = temporary.join("uninstall.exe");
    std::fs::copy(&exe, &copy).map_err(|error| format!("cannot copy the uninstaller: {error}"))?;
    std::process::Command::new(&copy)
        .arg("--uninstall")
        .arg("--from-temp")
        .arg("--dir")
        .arg(&dir)
        .spawn()
        .map_err(|error| format!("cannot start the uninstaller: {error}"))?;
    Ok(ExitCode::SUCCESS)
}

#[cfg(windows)]
fn uninstall_at(manifest: &archive::Manifest, dir: &Path) -> Result<(), String> {
    // In the GUI path the copy waits for this process to release the install
    // folder, so retry for a moment instead of failing on a locked file.
    let mut last = None;
    for _ in 0..50 {
        match install::uninstall(manifest, dir) {
            Ok(()) => return Ok(()),
            Err(error) => {
                last = Some(error);
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
        }
    }
    Err(last.unwrap_or_else(|| "the uninstaller could not remove ESP.".to_string()))
}

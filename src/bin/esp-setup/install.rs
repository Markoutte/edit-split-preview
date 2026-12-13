//! Copying the payload into the install folder and taking it away again.

use std::fs;
use std::path::{Path, PathBuf};

use crate::archive::{crc32, Manifest};
use crate::winshell;

pub struct Options {
    pub dir: PathBuf,
    pub shortcuts: bool,
    pub desktop_shortcut: bool,
    pub associations: bool,
    pub uninstall_entry: bool,
}

pub fn install(manifest: &Manifest, payload: &[u8], options: &Options) -> Result<(), String> {
    let dir = &options.dir;
    if dir.exists() && !dir.is_dir() {
        return Err(format!("{} is a file, not a folder.", dir.display()));
    }
    let installed_exe = dir.join(&manifest.exe_name);
    if installed_exe.exists() && is_locked(&installed_exe) {
        return Err(in_use_message());
    }

    fs::create_dir_all(dir).map_err(|error| create_error(dir, &error))?;
    for entry in &manifest.entries {
        let start = entry.offset as usize;
        let end = start + entry.size as usize;
        let data = payload
            .get(start..end)
            .ok_or_else(|| format!("{} is missing from the setup file.", entry.path))?;
        if crc32(data) != entry.crc32 {
            return Err(format!(
                "{} is damaged in the setup file. Download the setup again.",
                entry.path
            ));
        }
        let target = join_relative(dir, &entry.path);
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|error| create_error(parent, &error))?;
        }
        fs::write(&target, data).map_err(|error| write_error(&target, &error))?;
    }

    if let Err(error) = register(manifest, options) {
        let _ = uninstall(manifest, dir);
        return Err(error);
    }
    Ok(())
}

fn register(manifest: &Manifest, options: &Options) -> Result<(), String> {
    if options.shortcuts {
        winshell::create_start_menu_shortcut(&options.dir, &manifest.exe_name)?;
        if options.desktop_shortcut {
            winshell::create_desktop_shortcut(&options.dir, &manifest.exe_name)?;
        }
    }
    if options.associations {
        winshell::register_associations(&options.dir, &manifest.exe_name)?;
    }
    if options.uninstall_entry {
        winshell::register_uninstall_entry(manifest, &options.dir)?;
    }
    Ok(())
}

/// Remove everything the setup created. Missing files and registry entries are
/// fine; the uninstaller runs this on install failures as well.
pub fn uninstall(manifest: &Manifest, dir: &Path) -> Result<(), String> {
    let mut problems = Vec::new();

    for entry in &manifest.entries {
        let target = join_relative(dir, &entry.path);
        match fs::remove_file(&target) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => problems.push(remove_error(&target, &error)),
        }
    }

    // Remove the folders the files lived in, deepest first, but only while
    // they are empty: the user may have put other documents next to ESP.
    let mut folders: Vec<PathBuf> = manifest
        .entries
        .iter()
        .filter_map(|entry| join_relative(dir, &entry.path).parent().map(Path::to_path_buf))
        .filter(|folder| folder.starts_with(dir))
        .collect();
    folders.sort();
    folders.dedup();
    folders.sort_by_key(|folder| std::cmp::Reverse(folder.components().count()));
    for folder in folders {
        let _ = fs::remove_dir(&folder);
    }

    // Windows keeps the image of a running program locked. That only happens
    // when the uninstaller does the work in place; schedule it for the next
    // boot so the folder still goes away.
    let uninstaller = dir.join("uninstall.exe");
    if uninstaller.exists() && fs::remove_file(&uninstaller).is_err() {
        let _ = winshell::delete_on_reboot(&uninstaller);
    }

    if dir.is_dir() {
        let empty = fs::read_dir(dir)
            .map(|mut entries| entries.next().is_none())
            .unwrap_or(false);
        if empty {
            let _ = fs::remove_dir(dir);
        } else if only_uninstaller_left(dir) {
            let _ = winshell::delete_on_reboot(dir);
        }
    }

    winshell::remove_shortcuts();
    winshell::unregister_associations(&manifest.exe_name);
    winshell::remove_uninstall_entry();

    if problems.is_empty() {
        Ok(())
    } else {
        Err(problems.join("\n"))
    }
}

fn only_uninstaller_left(dir: &Path) -> bool {
    fs::read_dir(dir)
        .map(|entries| {
            entries
                .flatten()
                .all(|entry| entry.file_name().to_string_lossy().eq_ignore_ascii_case("uninstall.exe"))
        })
        .unwrap_or(false)
}

fn join_relative(dir: &Path, relative: &str) -> PathBuf {
    let mut path = dir.to_path_buf();
    for part in relative.split('/') {
        path.push(part);
    }
    path
}

fn is_locked(path: &Path) -> bool {
    match fs::OpenOptions::new().write(true).open(path) {
        Ok(_) => false,
        Err(error) => is_in_use(&error),
    }
}

fn is_in_use(error: &std::io::Error) -> bool {
    // ERROR_SHARING_VIOLATION and ERROR_LOCK_VIOLATION.
    matches!(error.raw_os_error(), Some(32) | Some(33))
}

fn is_access_denied(error: &std::io::Error) -> bool {
    error.raw_os_error() == Some(5)
}

fn in_use_message() -> String {
    "ESP is running, or one of its files is in use. Close ESP and run the setup again."
        .to_string()
}

/// Windows' own message for a denied write is localised and says nothing about
/// what to do next, so explain the common case here.
fn access_message(path: &Path) -> String {
    format!(
        "Windows denied access to {}.\n\nChoose another folder if you can, or start the setup \
by double-clicking it in Explorer: a restricted or sandboxed shell can block writes outside \
its own workspace.",
        path.display()
    )
}

fn create_error(path: &Path, error: &std::io::Error) -> String {
    if is_access_denied(error) {
        access_message(path)
    } else {
        format!("cannot create {}: {error}", path.display())
    }
}

fn write_error(path: &Path, error: &std::io::Error) -> String {
    if is_in_use(error) {
        in_use_message()
    } else if is_access_denied(error) {
        access_message(path)
    } else {
        format!("cannot write {}: {error}", path.display())
    }
}

fn remove_error(path: &Path, error: &std::io::Error) -> String {
    if is_in_use(error) {
        in_use_message()
    } else if is_access_denied(error) {
        access_message(path)
    } else {
        format!("cannot remove {}: {error}", path.display())
    }
}

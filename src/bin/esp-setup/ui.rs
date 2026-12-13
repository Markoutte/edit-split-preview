//! The setup dialogs: native task dialogs plus the shell folder picker, so the
//! installer needs no custom window code.

use std::mem::size_of;
use std::path::{Path, PathBuf};

use windows::core::{BOOL, HSTRING, PCWSTR};
use windows::Win32::System::Com::{CoCreateInstance, CoTaskMemFree, CLSCTX_INPROC_SERVER};
use windows::Win32::UI::Controls::{
    TaskDialogIndirect, TASKDIALOGCONFIG, TASKDIALOGCONFIG_0, TASKDIALOG_BUTTON,
    TASKDIALOG_COMMON_BUTTON_FLAGS, TDCBF_CANCEL_BUTTON, TDCBF_OK_BUTTON, TD_ERROR_ICON,
    TD_INFORMATION_ICON, TDF_ALLOW_DIALOG_CANCELLATION, TDF_EXPAND_FOOTER_AREA, TDF_USE_COMMAND_LINKS,
};
use windows::Win32::UI::Shell::{
    FileOpenDialog, IFileOpenDialog, IShellItem, SHCreateItemFromParsingName, FOS_FORCEFILESYSTEM,
    FOS_PATHMUSTEXIST, FOS_PICKFOLDERS, SIGDN_FILESYSPATH,
};

use crate::archive::Manifest;
use crate::log;
use crate::winshell;

const WEBVIEW2_HELP: &str = "ESP needs the Microsoft Edge WebView2 Runtime. Windows 11 and \
most Windows 10 installs already have it. If ESP reports a missing runtime, install it from \
https://go.microsoft.com/fwlink/p/?LinkId=2124703 and start ESP again.";

pub enum Choice {
    Install,
    ChangeFolder,
    Cancel,
}

/// What to do after the install failed.
pub enum Retry {
    ChangeFolder,
    Close,
}

struct Config {
    window_title: &'static str,
    instruction: String,
    content: String,
    expanded: Option<(String, String)>,
    verification: Option<(&'static str, bool)>,
    buttons: Vec<(i32, String)>,
    cancel_button: bool,
    command_links: bool,
    error: bool,
}

/// Show one task dialog and return the pressed button plus the state of the
/// verification checkbox.
fn show(config: &Config) -> Option<(i32, bool)> {
    let window_title = HSTRING::from(config.window_title);
    let instruction = HSTRING::from(config.instruction.as_str());
    let content = HSTRING::from(config.content.as_str());
    let expanded = config
        .expanded
        .as_ref()
        .map(|(text, _)| HSTRING::from(text.as_str()));
    let expanded_caption = config
        .expanded
        .as_ref()
        .map(|(_, caption)| HSTRING::from(caption.as_str()));
    let verification_text = config.verification.map(|(text, _)| HSTRING::from(text));

    let button_texts: Vec<HSTRING> = config
        .buttons
        .iter()
        .map(|(_, text)| HSTRING::from(text.as_str()))
        .collect();
    let buttons: Vec<TASKDIALOG_BUTTON> = config
        .buttons
        .iter()
        .zip(&button_texts)
        .map(|((id, _), text)| TASKDIALOG_BUTTON {
            nButtonID: *id,
            pszButtonText: PCWSTR(text.as_ptr()),
        })
        .collect();

    let mut flags = TDF_ALLOW_DIALOG_CANCELLATION;
    if config.command_links {
        flags |= TDF_USE_COMMAND_LINKS;
    }
    if expanded.is_some() {
        flags |= TDF_EXPAND_FOOTER_AREA;
    }

    let common_buttons = if config.cancel_button {
        TDCBF_CANCEL_BUTTON
    } else if config.buttons.is_empty() {
        TDCBF_OK_BUTTON
    } else {
        TASKDIALOG_COMMON_BUTTON_FLAGS(0)
    };

    let wide = |text: &Option<HSTRING>| match text {
        Some(text) => PCWSTR(text.as_ptr()),
        None => PCWSTR::null(),
    };

    let dialog = TASKDIALOGCONFIG {
        cbSize: size_of::<TASKDIALOGCONFIG>() as u32,
        dwFlags: flags,
        dwCommonButtons: common_buttons,
        pszWindowTitle: PCWSTR(window_title.as_ptr()),
        Anonymous1: TASKDIALOGCONFIG_0 {
            pszMainIcon: if config.error {
                TD_ERROR_ICON
            } else {
                TD_INFORMATION_ICON
            },
        },
        pszMainInstruction: PCWSTR(instruction.as_ptr()),
        pszContent: PCWSTR(content.as_ptr()),
        cButtons: buttons.len() as u32,
        pButtons: buttons.as_ptr(),
        nDefaultButton: config.buttons.first().map(|(id, _)| *id).unwrap_or(1),
        pszVerificationText: wide(&verification_text),
        pszExpandedInformation: wide(&expanded),
        pszExpandedControlText: wide(&expanded_caption),
        ..Default::default()
    };

    let mut pressed = 0i32;
    let mut checked = BOOL::from(config.verification.map(|(_, checked)| checked).unwrap_or(false));
    let verification = if verification_text.is_some() {
        Some(&mut checked as *mut BOOL)
    } else {
        None
    };
    unsafe {
        TaskDialogIndirect(&dialog, Some(&mut pressed), None, verification).ok()?;
    }
    Some((pressed, checked.as_bool()))
}

pub fn ask_install(manifest: &Manifest, dir: &Path, desktop_shortcut: &mut bool) -> Choice {
    let content = format!(
        "{} {} will be installed in:\n{}\n\nThe setup adds a Start Menu shortcut and lists ESP \
under \"Open with\" for Markdown, CSV, todo.txt and Graphviz files. Administrator rights are \
not needed.",
        manifest.app_name,
        manifest.version,
        dir.display()
    );
    let expanded = winshell::webview2_missing()
        .then(|| (WEBVIEW2_HELP.to_string(), "About the WebView2 runtime".to_string()));

    let config = Config {
        window_title: "ESP Setup",
        instruction: format!("Install {} {} for this user?", manifest.app_name, manifest.version),
        content,
        expanded,
        verification: Some(("Also create a desktop shortcut", *desktop_shortcut)),
        buttons: vec![
            (100, format!("Install {}", manifest.app_name)),
            (101, "Change the install folder…".to_string()),
        ],
        cancel_button: true,
        command_links: true,
        error: false,
    };

    match show(&config) {
        Some((id, checked)) => {
            *desktop_shortcut = checked;
            log::write(&format!(
                "install dialog: button {id}, desktop shortcut {checked}"
            ));
            match id {
                100 => Choice::Install,
                101 => Choice::ChangeFolder,
                _ => Choice::Cancel,
            }
        }
        None => {
            log::write("the install dialog could not be shown");
            Choice::Cancel
        }
    }
}

pub fn pick_folder(current: &Path) -> Option<PathBuf> {
    unsafe {
        let dialog: IFileOpenDialog =
            CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER).ok()?;
        let options =
            dialog.GetOptions().ok()? | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST | FOS_PICKFOLDERS;
        dialog.SetOptions(options).ok()?;
        let _ = dialog.SetTitle(&HSTRING::from("Choose where to install ESP"));

        let start: windows::core::Result<IShellItem> =
            SHCreateItemFromParsingName(&HSTRING::from(current), None);
        if let Ok(item) = start {
            let _ = dialog.SetFolder(&item);
        }

        if dialog.Show(None).is_err() {
            log::write("the folder picker was cancelled");
            return None;
        }
        let item = dialog.GetResult().ok()?;
        let name = item.GetDisplayName(SIGDN_FILESYSPATH).ok()?;
        let path = name.to_string().ok().map(PathBuf::from);
        CoTaskMemFree(Some(name.0 as *const std::ffi::c_void));
        let path = path.filter(|path| path.is_dir());
        log::write(&format!("folder picker: {path:?}"));
        path
    }
}

/// The final page. Returns true when the user asked to start ESP.
pub fn ask_launch(manifest: &Manifest, dir: &Path, webview2_missing: bool) -> bool {
    let mut content = format!(
        "{} {} is installed in:\n{}\n\nOpen ESP from the Start Menu, or run:\n{}",
        manifest.app_name,
        manifest.version,
        dir.display(),
        dir.join(&manifest.exe_name).display()
    );
    if webview2_missing {
        content.push_str("\n\n");
        content.push_str(WEBVIEW2_HELP);
    }

    let config = Config {
        window_title: "ESP Setup",
        instruction: format!("{} {} is installed", manifest.app_name, manifest.version),
        content,
        expanded: None,
        verification: Some(("Launch ESP", true)),
        buttons: Vec::new(),
        cancel_button: false,
        command_links: false,
        error: false,
    };
    match show(&config) {
        Some((_, launch)) => {
            log::write(&format!("finish dialog: launch {launch}"));
            launch
        }
        None => false,
    }
}

pub fn ask_uninstall(manifest: &Manifest, dir: &Path) -> bool {
    let config = Config {
        window_title: "ESP Uninstall",
        instruction: format!("Remove {} {}?", manifest.app_name, manifest.version),
        content: format!(
            "{} will be removed from:\n{}\n\nYour documents and your ESP settings in \
%LOCALAPPDATA%\\ESP are kept.",
            manifest.app_name,
            dir.display()
        ),
        expanded: None,
        verification: None,
        buttons: vec![
            (100, format!("Remove {}", manifest.app_name)),
            (101, "Keep ESP".to_string()),
        ],
        cancel_button: false,
        command_links: true,
        error: false,
    };
    match show(&config) {
        Some((id, _)) => {
            log::write(&format!("uninstall dialog: button {id}"));
            id == 100
        }
        None => {
            log::write("the uninstall dialog could not be shown");
            false
        }
    }
}

pub fn removed(manifest: &Manifest, dir: &Path) {
    let config = Config {
        window_title: "ESP Uninstall",
        instruction: format!("{} was removed", manifest.app_name),
        content: format!(
            "{} is no longer installed in {}.\n\nYour documents and your ESP settings in \
%LOCALAPPDATA%\\ESP were left untouched.",
            manifest.app_name,
            dir.display()
        ),
        expanded: None,
        verification: None,
        buttons: Vec::new(),
        cancel_button: false,
        command_links: false,
        error: false,
    };
    let _ = show(&config);
}

pub fn error(instruction: &str, detail: &str) {
    let config = Config {
        window_title: "ESP Setup",
        instruction: instruction.to_string(),
        content: detail.to_string(),
        expanded: None,
        verification: None,
        buttons: Vec::new(),
        cancel_button: false,
        command_links: false,
        error: true,
    };
    let _ = show(&config);
}

/// Offered when writing the files failed, so a folder Windows will not let us
/// use is not a dead end.
pub fn install_failed(detail: &str) -> Retry {
    let config = Config {
        window_title: "ESP Setup",
        instruction: "ESP could not be installed".to_string(),
        content: detail.to_string(),
        expanded: None,
        verification: None,
        buttons: vec![
            (100, "Choose another folder…".to_string()),
            (101, "Close".to_string()),
        ],
        cancel_button: false,
        command_links: true,
        error: true,
    };
    match show(&config) {
        Some((100, _)) => Retry::ChangeFolder,
        _ => Retry::Close,
    }
}

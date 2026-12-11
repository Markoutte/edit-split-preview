//! Native Windows dialogs: file pickers, save panels and task dialogs.
//!
//! Every dialog is queued through the shell and opened from the message loop,
//! never from inside a document-model call: `IFileDialog::Show` and
//! `TaskDialogIndirect` pump messages, and a document callback must not run
//! while the model is borrowed.

use std::mem::size_of;
use std::path::PathBuf;

use windows::core::{w, HSTRING, PCWSTR};
use windows::Win32::Foundation::HWND;
use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER};
use windows::Win32::UI::Controls::{
    TaskDialogIndirect, TASKDIALOGCONFIG, TASKDIALOGCONFIG_0, TASKDIALOG_BUTTON, TDCBF_OK_BUTTON,
    TDF_ALLOW_DIALOG_CANCELLATION, TDF_POSITION_RELATIVE_TO_WINDOW, TD_INFORMATION_ICON,
};
use windows::Win32::UI::Shell::Common::COMDLG_FILTERSPEC;
use windows::Win32::UI::Shell::{
    FileOpenDialog, FileSaveDialog, IFileOpenDialog, IFileSaveDialog, IShellItem,
    SHCreateItemFromParsingName, FOS_FILEMUSTEXIST, FOS_FORCEFILESYSTEM, FOS_OVERWRITEPROMPT,
    FOS_PATHMUSTEXIST, FOS_PICKFOLDERS, SIGDN_FILESYSPATH,
};

use webview2_com::take_pwstr;

use crate::windows::{on_dialog_answer, on_dialog_path};

pub enum Dialog {
    Open {
        request: u64,
        dir: Option<String>,
    },
    Folder {
        request: u64,
        dir: Option<String>,
    },
    Save {
        request: u64,
        dir: Option<String>,
        name: String,
        extension: String,
        title: String,
    },
    Confirm {
        request: u64,
        title: String,
        detail: String,
        accept: String,
        reject: String,
        cancel: String,
    },
    Alert {
        title: String,
        detail: String,
    },
    About {
        version: String,
    },
}

/// Open filters, shared by the picker and the save panel's "all supported" row.
fn open_filters() -> Vec<(HSTRING, HSTRING)> {
    let rows = [
        (
            "All supported documents",
            "*.md;*.markdown;*.mdown;*.mkd;*.mdx;*.txt;*.csv;*.tsv;*.tab;*.todo;*.todotxt;*.dot;*.gv",
        ),
        (
            "Markdown",
            "*.md;*.markdown;*.mdown;*.mkd;*.mdx;*.txt",
        ),
        ("CSV tables", "*.csv;*.tsv;*.tab"),
        ("Todo.txt", "*.todo.txt;*.todotxt;*.todo;todo.txt;done.txt"),
        ("Graphviz DOT", "*.dot;*.gv"),
        ("All files", "*.*"),
    ];
    rows.iter()
        .map(|(name, spec)| (HSTRING::from(*name), HSTRING::from(*spec)))
        .collect()
}

fn save_filters(extension: &str) -> Vec<(HSTRING, HSTRING)> {
    let rows: [(&str, &str); 2] = match extension {
        "md" => [("Markdown", "*.md;*.markdown;*.txt"), ("All files", "*.*")],
        "csv" => [("CSV tables", "*.csv;*.tsv"), ("All files", "*.*")],
        "todo.txt" => [
            ("Todo.txt", "*.todo.txt;*.todotxt;*.todo"),
            ("All files", "*.*"),
        ],
        "dot" => [("Graphviz DOT", "*.dot;*.gv"), ("All files", "*.*")],
        "html" => [("HTML", "*.html;*.htm"), ("All files", "*.*")],
        _ => [("All files", "*.*"), ("All files", "*.*")],
    };
    rows.iter()
        .map(|(name, spec)| (HSTRING::from(*name), HSTRING::from(*spec)))
        .collect()
}

fn filter_specs(filters: &[(HSTRING, HSTRING)]) -> Vec<COMDLG_FILTERSPEC> {
    filters
        .iter()
        .map(|(name, spec)| COMDLG_FILTERSPEC {
            pszName: PCWSTR(name.as_ptr()),
            pszSpec: PCWSTR(spec.as_ptr()),
        })
        .collect()
}

unsafe fn folder_item(dir: &str) -> windows::core::Result<IShellItem> {
    SHCreateItemFromParsingName(&HSTRING::from(dir), None)
}

unsafe fn item_path(item: &IShellItem) -> windows::core::Result<PathBuf> {
    let name = item.GetDisplayName(SIGDN_FILESYSPATH)?;
    Ok(PathBuf::from(take_pwstr(name)))
}

unsafe fn open_dialog(hwnd: HWND, request: u64, dir: Option<&str>) {
    let result = (|| -> windows::core::Result<Option<PathBuf>> {
        let dialog: IFileOpenDialog =
            CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)?;
        let options =
            dialog.GetOptions()? | FOS_FORCEFILESYSTEM | FOS_FILEMUSTEXIST | FOS_PATHMUSTEXIST;
        dialog.SetOptions(options)?;
        let filters = open_filters();
        let specs = filter_specs(&filters);
        dialog.SetFileTypes(&specs)?;
        dialog.SetFileTypeIndex(1)?;
        if let Some(dir) = dir.filter(|dir| !dir.is_empty()) {
            if let Ok(item) = folder_item(dir) {
                let _ = dialog.SetFolder(&item);
            }
        }
        if dialog.Show(Some(hwnd)).is_err() {
            return Ok(None);
        }
        let item = dialog.GetResult()?;
        Ok(Some(item_path(&item)?))
    })();

    match result {
        Ok(path) => on_dialog_path(request, path),
        Err(error) => {
            eprintln!("mdview: open dialog failed: {error}");
            on_dialog_path(request, None);
        }
    }
}

unsafe fn folder_dialog(hwnd: HWND, request: u64, dir: Option<&str>) {
    let result = (|| -> windows::core::Result<Option<PathBuf>> {
        let dialog: IFileOpenDialog =
            CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)?;
        let options =
            dialog.GetOptions()? | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST | FOS_PICKFOLDERS;
        dialog.SetOptions(options)?;
        let title = HSTRING::from("Open Folder");
        let _ = dialog.SetTitle(&title);
        if let Some(dir) = dir.filter(|dir| !dir.is_empty()) {
            if let Ok(item) = folder_item(dir) {
                let _ = dialog.SetFolder(&item);
            }
        }
        if dialog.Show(Some(hwnd)).is_err() {
            return Ok(None);
        }
        let item = dialog.GetResult()?;
        Ok(Some(item_path(&item)?))
    })();

    match result {
        Ok(path) => on_dialog_path(request, path),
        Err(error) => {
            eprintln!("mdview: folder dialog failed: {error}");
            on_dialog_path(request, None);
        }
    }
}

unsafe fn save_dialog(
    hwnd: HWND,
    request: u64,
    dir: Option<&str>,
    name: &str,
    extension: &str,
    title: &str,
) {
    let result = (|| -> windows::core::Result<Option<PathBuf>> {
        let dialog: IFileSaveDialog =
            CoCreateInstance(&FileSaveDialog, None, CLSCTX_INPROC_SERVER)?;
        let options =
            dialog.GetOptions()? | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST | FOS_OVERWRITEPROMPT;
        dialog.SetOptions(options)?;
        let filters = save_filters(extension);
        let specs = filter_specs(&filters);
        dialog.SetFileTypes(&specs)?;
        dialog.SetFileTypeIndex(1)?;
        let title = HSTRING::from(title);
        let _ = dialog.SetTitle(&title);
        if !extension.is_empty() {
            let extension = HSTRING::from(extension);
            let _ = dialog.SetDefaultExtension(&extension);
        }
        if !name.is_empty() {
            let name = HSTRING::from(name);
            let _ = dialog.SetFileName(&name);
        }
        if let Some(dir) = dir.filter(|dir| !dir.is_empty()) {
            if let Ok(item) = folder_item(dir) {
                let _ = dialog.SetFolder(&item);
            }
        }
        if dialog.Show(Some(hwnd)).is_err() {
            return Ok(None);
        }
        let item = dialog.GetResult()?;
        Ok(Some(item_path(&item)?))
    })();

    match result {
        Ok(path) => on_dialog_path(request, path),
        Err(error) => {
            eprintln!("mdview: save dialog failed: {error}");
            on_dialog_path(request, None);
        }
    }
}

unsafe fn confirm_dialog(
    hwnd: HWND,
    request: u64,
    title: &str,
    detail: &str,
    accept: &str,
    reject: &str,
    cancel: &str,
) {
    let accept = HSTRING::from(accept);
    let reject = HSTRING::from(reject);
    let cancel = HSTRING::from(cancel);
    let title = HSTRING::from(title);
    let detail = HSTRING::from(detail);
    let buttons = [
        TASKDIALOG_BUTTON {
            nButtonID: 100,
            pszButtonText: PCWSTR(accept.as_ptr()),
        },
        TASKDIALOG_BUTTON {
            nButtonID: 101,
            pszButtonText: PCWSTR(reject.as_ptr()),
        },
        TASKDIALOG_BUTTON {
            nButtonID: 102,
            pszButtonText: PCWSTR(cancel.as_ptr()),
        },
    ];
    let config = TASKDIALOGCONFIG {
        cbSize: size_of::<TASKDIALOGCONFIG>() as u32,
        hwndParent: hwnd,
        dwFlags: TDF_ALLOW_DIALOG_CANCELLATION | TDF_POSITION_RELATIVE_TO_WINDOW,
        pszWindowTitle: w!("ESP"),
        Anonymous1: TASKDIALOGCONFIG_0 {
            pszMainIcon: TD_INFORMATION_ICON,
        },
        pszMainInstruction: PCWSTR(title.as_ptr()),
        pszContent: PCWSTR(detail.as_ptr()),
        cButtons: buttons.len() as u32,
        pButtons: buttons.as_ptr(),
        nDefaultButton: 100,
        ..Default::default()
    };

    let mut pressed = 0i32;
    let outcome = TaskDialogIndirect(&config, Some(&mut pressed), None, None);
    let answer = if outcome.is_err() {
        0
    } else {
        match pressed {
            100 => 2,
            101 => 1,
            _ => 0,
        }
    };
    on_dialog_answer(request, answer);
}

unsafe fn message_dialog(hwnd: HWND, title: &str, detail: &str) {
    let title = HSTRING::from(title);
    let detail = HSTRING::from(detail);
    let config = TASKDIALOGCONFIG {
        cbSize: size_of::<TASKDIALOGCONFIG>() as u32,
        hwndParent: hwnd,
        dwFlags: TDF_ALLOW_DIALOG_CANCELLATION | TDF_POSITION_RELATIVE_TO_WINDOW,
        dwCommonButtons: TDCBF_OK_BUTTON,
        pszWindowTitle: w!("ESP"),
        Anonymous1: TASKDIALOGCONFIG_0 {
            pszMainIcon: TD_INFORMATION_ICON,
        },
        pszMainInstruction: PCWSTR(title.as_ptr()),
        pszContent: PCWSTR(detail.as_ptr()),
        ..Default::default()
    };
    let _ = TaskDialogIndirect(&config, None, None, None);
}

/// Queue a dialog; the shell opens it from the message loop. `IFileDialog` and
/// `TaskDialogIndirect` pump messages, so they must not run while the document
/// model is borrowed.
pub fn queue(win: u64, dialog: Dialog) {
    crate::windows::shell::queue_dialog(win, dialog);
}

pub fn show_about(version: &str) {
    queue(
        0,
        Dialog::About {
            version: version.to_string(),
        },
    );
}

/// Open one queued dialog. Runs on the UI thread from the message loop.
pub fn run(hwnd: HWND, dialog: Dialog) {
    unsafe {
        match dialog {
            Dialog::Open { request, dir } => open_dialog(hwnd, request, dir.as_deref()),
            Dialog::Folder { request, dir } => folder_dialog(hwnd, request, dir.as_deref()),
            Dialog::Save {
                request,
                dir,
                name,
                extension,
                title,
            } => save_dialog(hwnd, request, dir.as_deref(), &name, &extension, &title),
            Dialog::Confirm {
                request,
                title,
                detail,
                accept,
                reject,
                cancel,
            } => confirm_dialog(hwnd, request, &title, &detail, &accept, &reject, &cancel),
            Dialog::Alert { title, detail } => message_dialog(hwnd, &title, &detail),
            Dialog::About { version } => {
                let detail = format!(
                    "Version {version}\n\n\
                     A fast, native Markdown, CSV, todo.txt and Graphviz DOT reader and editor.\n\n\
                     Rendering: marked, DOMPurify, KaTeX, Mermaid, Graphviz, Vis.js and CodeMirror.\n\
                     Web view: Microsoft Edge WebView2.\n\n\
                     MIT licensed."
                );
                message_dialog(hwnd, "ESP", &detail);
            }
        }
    }
}

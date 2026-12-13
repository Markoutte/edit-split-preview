//! The Windows side of the setup: known folders, Start Menu shortcuts, the
//! "Open with" and Settings > Apps registry entries, and the WebView2 check.

use std::ffi::c_void;
use std::path::{Path, PathBuf};

use windows::core::{w, GUID, HSTRING, Interface, PCWSTR};
use windows::Win32::System::Registry::HKEY;
use windows::Win32::System::Com::{
    CoCreateInstance, CoTaskMemFree, IPersistFile, CLSCTX_INPROC_SERVER,
};
use windows::Win32::System::Registry::{
    RegCloseKey, RegCreateKeyExW, RegDeleteTreeW, RegDeleteValueW, RegOpenKeyExW,
    RegQueryValueExW, RegSetValueExW, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_CREATE_SUB_KEY,
    KEY_READ, KEY_SET_VALUE, KEY_WOW64_32KEY, KEY_WOW64_64KEY, REG_DWORD, REG_NONE,
    REG_OPTION_NON_VOLATILE, REG_SAM_FLAGS, REG_SZ,
};
use windows::Win32::Storage::FileSystem::{MoveFileExW, MOVEFILE_DELAY_UNTIL_REBOOT};
use windows::Win32::UI::Shell::{
    IShellLinkW, SHGetKnownFolderPath, ShellExecuteW, ShellLink, FOLDERID_Desktop,
    FOLDERID_LocalAppData, FOLDERID_Programs, KF_FLAG_DEFAULT,
};
use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

use crate::archive::Manifest;

const CLASSES: &str = "Software\\Classes";
const UNINSTALL_KEY: &str = "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\ESP";
const SHORTCUT_NAME: &str = "ESP.lnk";
const SHORTCUT_DESCRIPTION: &str = "Read and edit Markdown, CSV, todo.txt and Graphviz DOT";

/// The document types ESP offers in the "Open with" menu. The ProgIDs and
/// extension lists match install.ps1, so both installers leave the same
/// registry behind.
struct Association {
    prog_id: &'static str,
    description: &'static str,
    extensions: &'static [&'static str],
}

const ASSOCIATIONS: [Association; 4] = [
    Association {
        prog_id: "ESP.mdview.markdown",
        description: "Markdown document",
        extensions: &[".md", ".markdown", ".mdown", ".mkd", ".mdx"],
    },
    Association {
        prog_id: "ESP.mdview.csv",
        description: "CSV table",
        extensions: &[".csv", ".tsv", ".tab"],
    },
    Association {
        prog_id: "ESP.mdview.todo",
        description: "Todo.txt task list",
        extensions: &[".todotxt", ".todo"],
    },
    Association {
        prog_id: "ESP.mdview.dot",
        description: "Graphviz DOT graph",
        extensions: &[".dot", ".gv"],
    },
];

/// Extensions listed under `Applications\esp.exe\SupportedTypes`, so ESP also
/// shows up in "Open with" for files without a dedicated ProgID, such as
/// `todo.txt`.
const OPEN_WITH_TYPES: [&str; 10] = [
    ".md", ".markdown", ".csv", ".tsv", ".tab", ".dot", ".gv", ".todotxt", ".todo", ".txt",
];

pub fn default_install_dir() -> PathBuf {
    if let Some(folder) = known_folder(&FOLDERID_LocalAppData) {
        return folder.join("Programs").join("ESP");
    }
    if let Ok(folder) = std::env::var("LOCALAPPDATA") {
        return PathBuf::from(folder).join("Programs").join("ESP");
    }
    PathBuf::from("ESP")
}

pub fn known_folder(id: &GUID) -> Option<PathBuf> {
    unsafe {
        let path = SHGetKnownFolderPath(id, KF_FLAG_DEFAULT, None).ok()?;
        let result = path.to_string().ok().map(PathBuf::from);
        CoTaskMemFree(Some(path.0 as *const c_void));
        result
    }
}

fn start_menu_shortcut() -> Option<PathBuf> {
    known_folder(&FOLDERID_Programs).map(|folder| folder.join(SHORTCUT_NAME))
}

fn desktop_shortcut() -> Option<PathBuf> {
    known_folder(&FOLDERID_Desktop).map(|folder| folder.join(SHORTCUT_NAME))
}

pub fn create_start_menu_shortcut(dir: &Path, exe_name: &str) -> Result<(), String> {
    let link = start_menu_shortcut().ok_or("the Start Menu folder could not be found")?;
    create_shortcut(&link, &dir.join(exe_name))
}

pub fn create_desktop_shortcut(dir: &Path, exe_name: &str) -> Result<(), String> {
    let link = desktop_shortcut().ok_or("the Desktop folder could not be found")?;
    create_shortcut(&link, &dir.join(exe_name))
}

fn create_shortcut(link: &Path, target: &Path) -> Result<(), String> {
    let working_directory = target.parent().unwrap_or_else(|| Path::new("."));
    unsafe {
        let shell: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)
            .map_err(|error| format!("cannot create a shortcut: {error}"))?;
        let target_wide = HSTRING::from(target);
        shell
            .SetPath(&target_wide)
            .map_err(|error| format!("cannot set the shortcut target: {error}"))?;
        shell
            .SetWorkingDirectory(&HSTRING::from(working_directory))
            .map_err(|error| format!("cannot set the shortcut working folder: {error}"))?;
        shell
            .SetDescription(&HSTRING::from(SHORTCUT_DESCRIPTION))
            .map_err(|error| format!("cannot describe the shortcut: {error}"))?;
        shell
            .SetIconLocation(&target_wide, 0)
            .map_err(|error| format!("cannot set the shortcut icon: {error}"))?;
        let file: IPersistFile = shell
            .cast()
            .map_err(|error| format!("cannot write the shortcut: {error}"))?;
        file.Save(&HSTRING::from(link), true)
            .map_err(|error| format!("cannot write {}: {error}", link.display()))?;
    }
    Ok(())
}

pub fn remove_shortcuts() {
    for link in [start_menu_shortcut(), desktop_shortcut()].into_iter().flatten() {
        let _ = std::fs::remove_file(link);
    }
}

pub fn launch(exe: &Path) {
    unsafe {
        let _ = ShellExecuteW(
            None,
            w!("open"),
            &HSTRING::from(exe),
            PCWSTR::null(),
            PCWSTR::null(),
            SW_SHOWNORMAL,
        );
    }
}

/// Schedules a file or folder for deletion at the next boot. The uninstaller
/// needs it for its own image, which Windows keeps locked while it runs.
pub fn delete_on_reboot(path: &Path) -> bool {
    if !path.exists() {
        return true;
    }
    unsafe {
        MoveFileExW(
            &HSTRING::from(path),
            PCWSTR::null(),
            MOVEFILE_DELAY_UNTIL_REBOOT,
        )
        .is_ok()
    }
}

pub fn register_associations(dir: &Path, exe_name: &str) -> Result<(), String> {
    let target = dir.join(exe_name);
    let command = format!("\"{}\" \"%1\"", target.display());
    let icon = format!("{},0", target.display());

    for association in &ASSOCIATIONS {
        let base = format!("{CLASSES}\\{}", association.prog_id);
        set_string(&base, None, association.description)?;
        set_string(&format!("{base}\\DefaultIcon"), None, &icon)?;
        set_string(&format!("{base}\\shell\\open\\command"), None, &command)?;
        for extension in association.extensions {
            set_flag(&format!("{CLASSES}\\{extension}\\OpenWithProgids"), association.prog_id)?;
        }
    }

    let app = format!("{CLASSES}\\Applications\\{exe_name}");
    set_string(&app, Some("FriendlyAppName"), "ESP")?;
    set_string(&format!("{app}\\shell\\open\\command"), None, &command)?;
    for extension in OPEN_WITH_TYPES {
        set_flag(&format!("{app}\\SupportedTypes"), extension)?;
    }
    Ok(())
}

pub fn unregister_associations(exe_name: &str) {
    for association in &ASSOCIATIONS {
        delete_tree(&format!("{CLASSES}\\{}", association.prog_id));
        for extension in association.extensions {
            let key = format!("{CLASSES}\\{extension}");
            delete_value(&format!("{key}\\OpenWithProgids"), Some(association.prog_id));
            // Only clear a default that still points at one of our ProgIDs.
            let current = read_string(HKEY_CURRENT_USER, &key, None, KEY_READ);
            if current
                .as_deref()
                .is_some_and(|value| value.starts_with("ESP.mdview."))
            {
                delete_value(&key, None);
            }
        }
    }
    delete_tree(&format!("{CLASSES}\\Applications\\{exe_name}"));
    // install.ps1 used the oldest name; clean it up if it is still around.
    delete_tree(&format!("{CLASSES}\\Applications\\mdview.exe"));
}

pub fn register_uninstall_entry(manifest: &Manifest, dir: &Path) -> Result<(), String> {
    let target = dir.join(&manifest.exe_name);
    let uninstaller = dir.join("uninstall.exe");
    set_string(UNINSTALL_KEY, Some("DisplayName"), &manifest.app_name)?;
    set_string(UNINSTALL_KEY, Some("DisplayVersion"), &manifest.version)?;
    set_string(UNINSTALL_KEY, Some("Publisher"), &manifest.publisher)?;
    set_string(UNINSTALL_KEY, Some("URLInfoAbout"), &manifest.homepage)?;
    set_string(
        UNINSTALL_KEY,
        Some("Comments"),
        "Native Markdown, CSV, todo.txt and Graphviz editor",
    )?;
    set_string(UNINSTALL_KEY, Some("InstallLocation"), &dir.display().to_string())?;
    set_string(UNINSTALL_KEY, Some("DisplayIcon"), &format!("{},0", target.display()))?;
    set_string(
        UNINSTALL_KEY,
        Some("UninstallString"),
        &format!("\"{}\" --uninstall", uninstaller.display()),
    )?;
    set_string(
        UNINSTALL_KEY,
        Some("QuietUninstallString"),
        &format!("\"{}\" --uninstall --silent", uninstaller.display()),
    )?;
    set_dword(UNINSTALL_KEY, "EstimatedSize", manifest.payload_size.div_ceil(1024) as u32)?;
    set_dword(UNINSTALL_KEY, "NoModify", 1)?;
    set_dword(UNINSTALL_KEY, "NoRepair", 1)?;
    Ok(())
}

pub fn remove_uninstall_entry() {
    delete_tree(UNINSTALL_KEY);
}

/// The Edge WebView2 runtime registers its version under one of these keys;
/// install.ps1 checks the same ones.
pub fn webview2_missing() -> bool {
    const CLIENT: &str = "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";
    let user = format!("Software\\Microsoft\\EdgeUpdate\\Clients\\{CLIENT}");
    if read_string(HKEY_CURRENT_USER, &user, Some("pv"), KEY_READ).is_some() {
        return false;
    }
    let machine = format!("SOFTWARE\\Microsoft\\EdgeUpdate\\Clients\\{CLIENT}");
    if read_string(HKEY_LOCAL_MACHINE, &machine, Some("pv"), KEY_READ | KEY_WOW64_32KEY).is_some() {
        return false;
    }
    let machine64 = format!("SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\Clients\\{CLIENT}");
    if read_string(
        HKEY_LOCAL_MACHINE,
        &machine64,
        Some("pv"),
        KEY_READ | KEY_WOW64_64KEY,
    )
    .is_some()
    {
        return false;
    }
    true
}

fn write_value(
    key: &str,
    name: Option<&str>,
    kind: windows::Win32::System::Registry::REG_VALUE_TYPE,
    data: Option<&[u8]>,
) -> Result<(), String> {
    unsafe {
        let mut handle = HKEY::default();
        let key_wide = HSTRING::from(key);
        RegCreateKeyExW(
            HKEY_CURRENT_USER,
            &key_wide,
            None,
            PCWSTR::null(),
            REG_OPTION_NON_VOLATILE,
            KEY_SET_VALUE | KEY_CREATE_SUB_KEY,
            None,
            &mut handle,
            None,
        )
        .ok()
        .map_err(|error| format!("cannot open HKCU\\{key}: {error}"))?;
        let name_wide = name.map(HSTRING::from);
        let name_pointer = match &name_wide {
            Some(wide) => PCWSTR(wide.as_ptr()),
            None => PCWSTR::null(),
        };
        let status = RegSetValueExW(handle, name_pointer, None, kind, data);
        let _ = RegCloseKey(handle);
        status
            .ok()
            .map_err(|error| format!("cannot write HKCU\\{key}: {error}"))
    }
}

fn set_string(key: &str, name: Option<&str>, value: &str) -> Result<(), String> {
    let wide: Vec<u16> = value.encode_utf16().chain(std::iter::once(0)).collect();
    let bytes = unsafe {
        std::slice::from_raw_parts(wide.as_ptr().cast::<u8>(), wide.len() * std::mem::size_of::<u16>())
    };
    write_value(key, name, REG_SZ, Some(bytes))
}

fn set_flag(key: &str, name: &str) -> Result<(), String> {
    write_value(key, Some(name), REG_NONE, None)
}

fn set_dword(key: &str, name: &str, value: u32) -> Result<(), String> {
    write_value(key, Some(name), REG_DWORD, Some(&value.to_le_bytes()))
}

fn delete_tree(key: &str) {
    unsafe {
        let _ = RegDeleteTreeW(HKEY_CURRENT_USER, &HSTRING::from(key));
    }
}

fn delete_value(key: &str, name: Option<&str>) {
    unsafe {
        let mut handle = HKEY::default();
        if RegOpenKeyExW(
            HKEY_CURRENT_USER,
            &HSTRING::from(key),
            Some(0),
            KEY_SET_VALUE,
            &mut handle,
        )
        .is_err()
        {
            return;
        }
        let name_wide = name.map(HSTRING::from);
        let name_pointer = match &name_wide {
            Some(wide) => PCWSTR(wide.as_ptr()),
            None => PCWSTR::null(),
        };
        let _ = RegDeleteValueW(handle, name_pointer);
        let _ = RegCloseKey(handle);
    }
}

fn read_string(root: HKEY, key: &str, name: Option<&str>, extra: REG_SAM_FLAGS) -> Option<String> {
    unsafe {
        let mut handle = HKEY::default();
        if RegOpenKeyExW(root, &HSTRING::from(key), Some(0), KEY_READ | extra, &mut handle).is_err()
        {
            return None;
        }
        let name_wide = name.map(HSTRING::from);
        let name_pointer = match &name_wide {
            Some(wide) => PCWSTR(wide.as_ptr()),
            None => PCWSTR::null(),
        };

        let mut size = 0u32;
        let status = RegQueryValueExW(handle, name_pointer, None, None, None, Some(&mut size));
        if status.is_err() || size == 0 {
            let _ = RegCloseKey(handle);
            return None;
        }
        let mut buffer = vec![0u8; size as usize];
        let status = RegQueryValueExW(
            handle,
            name_pointer,
            None,
            None,
            Some(buffer.as_mut_ptr()),
            Some(&mut size),
        );
        let _ = RegCloseKey(handle);
        if status.is_err() {
            return None;
        }
        buffer.truncate(size as usize);
        while buffer.len() >= 2 && buffer[buffer.len() - 2..] == [0, 0] {
            buffer.truncate(buffer.len() - 2);
        }
        let wide: Vec<u16> = buffer
            .chunks_exact(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect();
        String::from_utf16(&wide).ok()
    }
}

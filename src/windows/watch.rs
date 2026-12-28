//! Native file watching with `ReadDirectoryChangesW`.
//!
//! Each watched document gets one overlapped directory watcher on a small
//! thread; a change is posted back to the UI thread as `WM_APP + 2` and the
//! shared document model decides whether the contents really changed.

use std::collections::HashMap;
use std::ffi::c_void;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::thread::JoinHandle;

use windows::core::HSTRING;
use windows::Win32::Foundation::{CloseHandle, HANDLE, HWND, LPARAM, WAIT_OBJECT_0, WPARAM};
use windows::Win32::Storage::FileSystem::{
    CreateFileW, ReadDirectoryChangesW, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OVERLAPPED,
    FILE_LIST_DIRECTORY, FILE_NOTIFY_CHANGE_FILE_NAME, FILE_NOTIFY_CHANGE_LAST_WRITE,
    FILE_NOTIFY_CHANGE_SIZE, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
};
use windows::Win32::System::Threading::{CreateEventW, WaitForMultipleObjects, INFINITE};
use windows::Win32::System::IO::{GetOverlappedResult, OVERLAPPED};
use windows::Win32::UI::WindowsAndMessaging::{PostMessageW, WM_APP};

use crate::windows::shell;

struct Watcher {
    path: PathBuf,
    /// Manual-reset event that asks the watcher thread to stop.
    stop: isize,
    thread: Option<JoinHandle<()>>,
}

static WATCHERS: Mutex<Option<HashMap<(u64, u64), Watcher>>> = Mutex::new(None);

pub fn watch(win: u64, tab: u64, path: &str) {
    let path = PathBuf::from(path);
    let Some(hwnd) = shell::hwnd_handle(win) else {
        return;
    };
    let key = (win, tab);
    let mut guard = WATCHERS.lock().unwrap();
    let watchers = guard.get_or_insert_with(HashMap::new);

    if let Some(existing) = watchers.get(&key) {
        if existing.path == path && existing.thread.is_some() {
            return;
        }
    }
    stop_and_join(watchers, key);

    let Some(stop) = unsafe { CreateEventW(None, true, false, None) }.ok() else {
        return;
    };
    let stop_raw = stop.0 as isize;
    let watched = path.clone();
    let hwnd_raw = hwnd.0 as isize;
    let thread = std::thread::Builder::new()
        .name("esp-file-watch".to_string())
        .spawn(move || unsafe {
            watcher_loop(hwnd_raw, tab, &watched, HANDLE(stop_raw as *mut c_void))
        })
        .ok();

    watchers.insert(
        key,
        Watcher {
            path,
            stop: stop_raw,
            thread,
        },
    );
}

pub fn unwatch(win: u64, tab: u64) {
    let mut guard = WATCHERS.lock().unwrap();
    if let Some(watchers) = guard.as_mut() {
        stop_and_join(watchers, (win, tab));
    }
}

pub fn unwatch_window(win: u64) {
    let mut guard = WATCHERS.lock().unwrap();
    if let Some(watchers) = guard.as_mut() {
        let keys: Vec<(u64, u64)> = watchers
            .keys()
            .filter(|(watched_win, _)| *watched_win == win)
            .copied()
            .collect();
        for key in keys {
            stop_and_join(watchers, key);
        }
    }
}

pub fn shutdown() {
    let mut guard = WATCHERS.lock().unwrap();
    if let Some(mut watchers) = guard.take() {
        let keys: Vec<(u64, u64)> = watchers.keys().copied().collect();
        for key in keys {
            stop_and_join(&mut watchers, key);
        }
    }
}

fn stop_and_join(watchers: &mut HashMap<(u64, u64), Watcher>, key: (u64, u64)) {
    let Some(watcher) = watchers.remove(&key) else {
        return;
    };
    unsafe {
        let _ = windows::Win32::System::Threading::SetEvent(HANDLE(watcher.stop as *mut c_void));
    }
    if let Some(thread) = watcher.thread {
        let _ = thread.join();
    }
    unsafe {
        let _ = CloseHandle(HANDLE(watcher.stop as *mut c_void));
    }
}

unsafe fn watcher_loop(hwnd: isize, tab: u64, path: &Path, stop: HANDLE) {
    let directory = path.parent().unwrap_or_else(|| Path::new("."));
    let wide = HSTRING::from(directory.to_string_lossy().as_ref());
    let Ok(handle) = CreateFileW(
        &wide,
        FILE_LIST_DIRECTORY.0,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        None,
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OVERLAPPED,
        None,
    ) else {
        shell::debug_log(&format!("watch {tab}: cannot open {}", directory.display()));
        return;
    };
    let Ok(io_event) = CreateEventW(None, true, false, None) else {
        let _ = CloseHandle(handle);
        return;
    };

    let mut buffer = [0u8; 4096];
    loop {
        let mut overlapped = OVERLAPPED {
            hEvent: io_event,
            ..Default::default()
        };
        // With overlapped I/O the byte count must be NULL; the count comes from
        // GetOverlappedResult when the operation completes.
        let started = ReadDirectoryChangesW(
            handle,
            buffer.as_mut_ptr() as *mut c_void,
            buffer.len() as u32,
            false,
            FILE_NOTIFY_CHANGE_LAST_WRITE | FILE_NOTIFY_CHANGE_SIZE | FILE_NOTIFY_CHANGE_FILE_NAME,
            None,
            Some(&mut overlapped),
            None,
        );
        if let Err(error) = started {
            shell::debug_log(&format!(
                "watch {tab}: ReadDirectoryChangesW failed: {error}"
            ));
            break;
        }

        let handles = [stop, io_event];
        let signalled = WaitForMultipleObjects(&handles, false, INFINITE);
        if signalled == WAIT_OBJECT_0 {
            break;
        }
        if signalled.0 != WAIT_OBJECT_0.0 + 1 {
            break;
        }
        let mut bytes = 0u32;
        let _ = GetOverlappedResult(handle, &overlapped, &mut bytes, false);
        shell::debug_log(&format!("watch {tab}: directory change ({bytes} bytes)"));
        if bytes > 0 {
            let _ = PostMessageW(
                Some(HWND(hwnd as *mut c_void)),
                WM_APP + shell::MSG_FILE_CHANGED,
                WPARAM(tab as usize),
                LPARAM(0),
            );
        }
    }

    let _ = CloseHandle(io_event);
    let _ = CloseHandle(handle);
}

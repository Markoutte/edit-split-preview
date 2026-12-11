//! Read-only slices of binary files for the hex preview.
//!
//! The viewer keeps one configurable native buffer and sends only a small
//! window of it to the web UI. [`MAX_BYTES`] is a safety cap for a single read.

use std::fs::{File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

/// Default binary viewer buffer (200 MiB).
pub const DEFAULT_BUFFER_BYTES: u64 = 200 * 1024 * 1024;
/// Hard upper bound for a single hex-view read (512 MiB).
pub const MAX_BYTES: u64 = 512 * 1024 * 1024;
/// Amount of bytes sent to the web UI for one rendered window (4 MiB).
pub const WINDOW_BYTES: u64 = 4 * 1024 * 1024;

static BUFFER_BYTES: AtomicU64 = AtomicU64::new(DEFAULT_BUFFER_BYTES);

/// Currently configured viewer buffer in bytes.
pub fn buffer_bytes() -> u64 {
    BUFFER_BYTES.load(Ordering::Relaxed).clamp(1, MAX_BYTES)
}

/// Set the viewer buffer, clamped to the safety range.
pub fn set_buffer_bytes(value: u64) {
    BUFFER_BYTES.store(value.clamp(1, MAX_BYTES), Ordering::Relaxed);
}

/// Browser-facing window size. It never exceeds the native cache.
pub fn window_bytes() -> u64 {
    WINDOW_BYTES.min(buffer_bytes())
}

pub struct Slice {
    /// Clamped file offset where the data starts.
    pub offset: u64,
    /// Bytes actually read.
    pub data: Vec<u8>,
}

/// Read `length` bytes starting at `offset`, clamped to the file size and to
/// [`MAX_BYTES`]. A missing file or read error is returned to the caller so the
/// UI can show a useful message.
pub fn read_slice(path: &Path, offset: u64, length: u64) -> std::io::Result<Slice> {
    let mut file = File::open(path)?;
    let file_size = file.metadata()?.len();
    let start = offset.min(file_size);
    let wanted = length.min(MAX_BYTES).min(file_size.saturating_sub(start));
    let mut data = Vec::with_capacity(wanted as usize);
    if wanted > 0 {
        file.seek(SeekFrom::Start(start))?;
        file.take(wanted).read_to_end(&mut data)?;
    }
    Ok(Slice {
        offset: start,
        data,
    })
}

/// Native per-tab cache. The web UI only receives a small window of this data.
pub struct Cache {
    pub path: std::path::PathBuf,
    pub start: u64,
    pub data: Vec<u8>,
}

impl Cache {
    fn end(&self) -> u64 {
        self.start + self.data.len() as u64
    }
}

pub struct Window {
    pub offset: u64,
    pub file_size: u64,
    pub data: Vec<u8>,
    pub cache_start: u64,
    pub cache_length: usize,
}

/// Load a browser window, using or refreshing the native cache as needed.
///
/// The cache holds up to the configured buffer size; only `window_length`
/// bytes are copied out for the web UI. A cache miss reads a new region from
/// disk centred on the requested offset.
pub fn read_window(
    path: &Path,
    cache: &mut Option<Cache>,
    offset: u64,
    window_length: u64,
    cache_bytes: u64,
) -> std::io::Result<Window> {
    let file_size = std::fs::metadata(path)?.len();
    if file_size == 0 {
        *cache = None;
        return Ok(Window {
            offset: 0,
            file_size: 0,
            data: Vec::new(),
            cache_start: 0,
            cache_length: 0,
        });
    }
    let cache_size = cache_bytes.clamp(1, MAX_BYTES).min(file_size);
    let max_window = WINDOW_BYTES.min(cache_size);
    let start = offset.min(file_size);
    let wanted = window_length
        .max(1)
        .min(max_window)
        .min(file_size.saturating_sub(start));

    let needs_reload = match cache.as_ref() {
        Some(existing)
            if existing.path == path
                && existing.start <= start
                && start + wanted <= existing.end() =>
        {
            false
        }
        _ => true,
    };
    if needs_reload {
        let cache_start = if file_size <= cache_size {
            0
        } else {
            let half = cache_size / 2;
            start.saturating_sub(half).min(file_size - cache_size)
        };
        let slice = read_slice(path, cache_start, cache_size)?;
        *cache = Some(Cache {
            path: path.to_path_buf(),
            start: slice.offset,
            data: slice.data,
        });
    }
    let existing = cache.as_ref().expect("cache was loaded");
    let begin = (start.saturating_sub(existing.start) as usize).min(existing.data.len());
    let end = (begin + wanted as usize).min(existing.data.len());
    let data = existing.data[begin..end].to_vec();
    Ok(Window {
        offset: start,
        file_size,
        data,
        cache_start: existing.start,
        cache_length: existing.data.len(),
    })
}

/// Overwrite a byte range in the file and keep the native cache in sync.
pub fn apply_edit(
    cache: &mut Option<Cache>,
    path: &Path,
    offset: u64,
    data: &[u8],
) -> std::io::Result<()> {
    if data.is_empty() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "No replacement bytes",
        ));
    }
    let mut file = OpenOptions::new().write(true).open(path)?;
    let file_size = file.metadata()?.len();
    let end = offset.checked_add(data.len() as u64).ok_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::InvalidInput, "Byte range is too large")
    })?;
    if end > file_size {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "Byte range is outside the file",
        ));
    }
    file.seek(SeekFrom::Start(offset))?;
    file.write_all(data)?;
    file.flush()?;

    let updated = match cache.as_mut() {
        Some(existing)
            if existing.path == path && offset >= existing.start && end <= existing.end() =>
        {
            let begin = (offset - existing.start) as usize;
            existing.data[begin..begin + data.len()].copy_from_slice(data);
            true
        }
        _ => false,
    };
    if !updated {
        *cache = None;
    }
    Ok(())
}

pub struct SearchHit {
    pub offset: u64,
    pub length: usize,
}

const SEARCH_CHUNK: usize = 1024 * 1024;
const MAX_QUERY: usize = 4096;

/// Turn a search field value into the byte sequence to look for.
///
/// * `hex` accepts `48 65 6c`, `0x48 0x65 0x6c` or `48656c`.
/// * `text` treats the query as UTF-8 text and searches ASCII
///   case-insensitively.
pub fn parse_query(query: &str, mode: &str) -> Result<(Vec<u8>, bool), String> {
    if mode == "hex" {
        let mut digits = String::new();
        for token in query.split_whitespace() {
            let token = token
                .strip_prefix("0x")
                .or_else(|| token.strip_prefix("0X"))
                .unwrap_or(token);
            if !token.chars().all(|c| c.is_ascii_hexdigit()) {
                return Err("Hex search expects bytes such as 48 65 6c".to_string());
            }
            digits.push_str(token);
        }
        if digits.is_empty() {
            return Err("Enter something to search for".to_string());
        }
        if digits.len() % 2 != 0 {
            return Err("Hex search needs an even number of digits".to_string());
        }
        if digits.len() / 2 > MAX_QUERY {
            return Err("Search query is too long".to_string());
        }
        let mut bytes = Vec::with_capacity(digits.len() / 2);
        let raw = digits.as_bytes();
        for index in (0..raw.len()).step_by(2) {
            let pair = std::str::from_utf8(&raw[index..index + 2]).unwrap_or("00");
            bytes.push(u8::from_str_radix(pair, 16).unwrap_or(0));
        }
        Ok((bytes, false))
    } else {
        let bytes = query.as_bytes().to_vec();
        if bytes.is_empty() {
            return Err("Enter something to search for".to_string());
        }
        if bytes.len() > MAX_QUERY {
            return Err("Search query is too long".to_string());
        }
        Ok((bytes, true))
    }
}

fn matches_at(haystack: &[u8], needle: &[u8], ignore_ascii_case: bool) -> bool {
    if haystack.len() < needle.len() {
        return false;
    }
    if ignore_ascii_case {
        haystack[..needle.len()]
            .iter()
            .zip(needle)
            .all(|(left, right)| left.eq_ignore_ascii_case(right))
    } else {
        &haystack[..needle.len()] == needle
    }
}

/// Scan the file from `start` for `needle` without loading it whole.
pub fn find(
    path: &Path,
    needle: &[u8],
    start: u64,
    ignore_ascii_case: bool,
) -> std::io::Result<Option<SearchHit>> {
    if needle.is_empty() || needle.len() > MAX_QUERY {
        return Ok(None);
    }
    let mut file = File::open(path)?;
    let file_size = file.metadata()?.len();
    if start >= file_size {
        return Ok(None);
    }
    file.seek(SeekFrom::Start(start))?;

    let overlap = needle.len().saturating_sub(1);
    let mut buffer = vec![0u8; SEARCH_CHUNK + overlap];
    let mut base = start;
    let mut carry = 0usize;
    loop {
        let read = file.read(&mut buffer[carry..])?;
        let total = carry + read;
        if total >= needle.len() {
            let mut found = None;
            for position in 0..=total - needle.len() {
                if matches_at(&buffer[position..], needle, ignore_ascii_case) {
                    found = Some(position);
                    break;
                }
            }
            if let Some(position) = found {
                let offset = base + position as u64;
                if offset + needle.len() as u64 <= file_size {
                    return Ok(Some(SearchHit {
                        offset,
                        length: needle.len(),
                    }));
                }
            }
        }
        if read == 0 {
            break;
        }
        let keep = overlap.min(total);
        if keep > 0 {
            buffer.copy_within(total - keep..total, 0);
        }
        base += (total - keep) as u64;
        carry = keep;
    }
    Ok(None)
}

/// Parse a query and scan the file in one step.
pub fn search(
    path: &Path,
    query: &str,
    mode: &str,
    start: u64,
) -> Result<Option<SearchHit>, String> {
    let (needle, ignore_ascii_case) = parse_query(query, mode)?;
    find(path, &needle, start, ignore_ascii_case).map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn temp_file(bytes: &[u8]) -> std::path::PathBuf {
        let mut path = std::env::temp_dir();
        path.push(format!(
            "mdview-hex-{}-{}.bin",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let mut file = File::create(&path).unwrap();
        file.write_all(bytes).unwrap();
        path
    }

    #[test]
    fn reads_a_slice() {
        let path = temp_file(b"0123456789");
        let slice = read_slice(&path, 3, 4).unwrap();
        assert_eq!(slice.offset, 3);
        assert_eq!(slice.data, b"3456");
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn buffer_size_is_clamped() {
        let original = buffer_bytes();
        set_buffer_bytes(50 * 1024 * 1024);
        assert_eq!(buffer_bytes(), 50 * 1024 * 1024);
        set_buffer_bytes(0);
        assert_eq!(buffer_bytes(), 1);
        set_buffer_bytes(MAX_BYTES + 1);
        assert_eq!(buffer_bytes(), MAX_BYTES);
        set_buffer_bytes(original);
    }

    #[test]
    fn serves_windows_from_cache_and_reloads_on_miss() {
        let path = temp_file(&(0..100u8).collect::<Vec<_>>());
        let mut cache = None;

        let first = read_window(&path, &mut cache, 10, 4, 20).unwrap();
        assert_eq!(first.offset, 10);
        assert_eq!(first.data, vec![10, 11, 12, 13]);
        let first_cache_start = cache.as_ref().unwrap().start;

        let hit = read_window(&path, &mut cache, 12, 4, 20).unwrap();
        assert_eq!(hit.data, vec![12, 13, 14, 15]);
        assert_eq!(cache.as_ref().unwrap().start, first_cache_start);

        let miss = read_window(&path, &mut cache, 80, 4, 20).unwrap();
        assert_eq!(miss.data, vec![80, 81, 82, 83]);
        assert_ne!(cache.as_ref().unwrap().start, first_cache_start);

        let capped = read_window(&path, &mut cache, 0, 50, 8).unwrap();
        assert_eq!(capped.data.len(), 8);

        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn applies_edits_to_the_file_and_cache() {
        let path = temp_file(&(0..100u8).collect::<Vec<_>>());
        let mut cache = None;
        read_window(&path, &mut cache, 10, 8, 20).unwrap();
        apply_edit(&mut cache, &path, 12, &[0xaa, 0xbb]).unwrap();
        let on_disk = std::fs::read(&path).unwrap();
        assert_eq!(&on_disk[12..14], &[0xaa, 0xbb]);
        let hit = read_window(&path, &mut cache, 10, 8, 20).unwrap();
        assert_eq!(&hit.data[2..4], &[0xaa, 0xbb]);
        assert!(apply_edit(&mut cache, &path, 100, &[1]).is_err());
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn clamps_offset_length_and_the_hard_cap() {
        let path = temp_file(b"abcdef");
        let past_end = read_slice(&path, 100, 8).unwrap();
        assert_eq!(past_end.offset, 6);
        assert!(past_end.data.is_empty());

        let capped = read_slice(&path, 0, MAX_BYTES + 1).unwrap();
        assert_eq!(capped.data, b"abcdef");
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn parses_text_and_hex_queries() {
        assert_eq!(
            parse_query("deadbeef", "text").unwrap(),
            (b"deadbeef".to_vec(), true)
        );
        assert_eq!(
            parse_query("48 65 6c 6c 6f", "hex").unwrap(),
            (b"Hello".to_vec(), false)
        );
        assert_eq!(
            parse_query("0x48 0x65", "hex").unwrap(),
            (b"He".to_vec(), false)
        );
        assert!(parse_query("abc", "hex").is_err());
        assert!(parse_query("", "text").is_err());
    }

    #[test]
    fn finds_text_and_hex_across_chunk_boundaries() {
        let path = temp_file(b"hello needle world");
        let hit = find(&path, b"needle", 0, false).unwrap().unwrap();
        assert_eq!(hit.offset, 6);
        assert_eq!(hit.length, 6);
        let _ = std::fs::remove_file(path);

        let boundary = 1024 * 1024 - 3;
        let mut data = vec![b'x'; boundary];
        data.extend_from_slice(b"needle");
        let path = temp_file(&data);
        let hit = find(&path, b"needle", 0, false).unwrap().unwrap();
        assert_eq!(hit.offset, boundary as u64);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn text_search_ignores_ascii_case() {
        let path = temp_file(b"Error and error");
        let hit = find(&path, b"error", 0, true).unwrap().unwrap();
        assert_eq!(hit.offset, 0);
        let second = find(&path, b"error", 1, true).unwrap().unwrap();
        assert_eq!(second.offset, 10);
        let _ = std::fs::remove_file(path);
    }
}

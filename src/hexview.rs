//! Read-only slices of binary files for the hex preview.
//!
//! The viewer keeps one configurable buffer and reloads it as the user moves
//! through the file. [`MAX_BYTES`] is only a safety cap for a single request.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

/// Default binary viewer buffer (200 MiB).
pub const DEFAULT_BUFFER_BYTES: u64 = 200 * 1024 * 1024;
/// Hard upper bound for a single hex-view read (512 MiB).
pub const MAX_BYTES: u64 = 512 * 1024 * 1024;

static BUFFER_BYTES: AtomicU64 = AtomicU64::new(DEFAULT_BUFFER_BYTES);

/// Currently configured viewer buffer in bytes.
pub fn buffer_bytes() -> u64 {
    BUFFER_BYTES.load(Ordering::Relaxed).clamp(1, MAX_BYTES)
}

/// Set the viewer buffer, clamped to the safety range.
pub fn set_buffer_bytes(value: u64) {
    BUFFER_BYTES.store(value.clamp(1, MAX_BYTES), Ordering::Relaxed);
}

pub struct Slice {
    /// Clamped file offset where the data starts.
    pub offset: u64,
    /// Total size of the file on disk.
    pub file_size: u64,
    /// Bytes actually read.
    pub data: Vec<u8>,
    /// Whether the caller asked for more than [`MAX_BYTES`].
    pub clipped: bool,
}

impl Slice {
    pub fn end(&self) -> u64 {
        self.offset + self.data.len() as u64
    }

    pub fn has_more(&self) -> bool {
        self.end() < self.file_size
    }
}

/// Read `length` bytes starting at `offset`, clamped to the file size and to
/// [`MAX_BYTES`]. A missing file or read error is returned to the caller so the
/// UI can show a useful message.
pub fn read_slice(path: &Path, offset: u64, length: u64) -> std::io::Result<Slice> {
    let mut file = File::open(path)?;
    let file_size = file.metadata()?.len();
    let start = offset.min(file_size);
    let clipped = length > MAX_BYTES;
    let wanted = length.min(MAX_BYTES).min(file_size.saturating_sub(start));
    let mut data = Vec::with_capacity(wanted as usize);
    if wanted > 0 {
        file.seek(SeekFrom::Start(start))?;
        file.take(wanted).read_to_end(&mut data)?;
    }
    Ok(Slice {
        offset: start,
        file_size,
        data,
        clipped,
    })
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
    fn reads_a_slice_and_reports_the_file_size() {
        let path = temp_file(b"0123456789");
        let slice = read_slice(&path, 3, 4).unwrap();
        assert_eq!(slice.offset, 3);
        assert_eq!(slice.file_size, 10);
        assert_eq!(slice.data, b"3456");
        assert!(slice.has_more());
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
    fn clamps_offset_length_and_the_hard_cap() {
        let path = temp_file(b"abcdef");
        let past_end = read_slice(&path, 100, 8).unwrap();
        assert_eq!(past_end.offset, 6);
        assert!(past_end.data.is_empty());

        let capped = read_slice(&path, 0, MAX_BYTES + 1).unwrap();
        assert!(capped.clipped);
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

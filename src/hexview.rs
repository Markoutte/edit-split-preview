//! Read-only slices of binary files for the hex preview.
//!
//! The viewer never loads an unbounded amount of data: each request reads at
//! most [`MAX_BYTES`] from a caller-selected offset.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

/// Largest number of bytes a single hex-view request may read (20 MiB).
pub const MAX_BYTES: u64 = 20 * 1024 * 1024;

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
    fn clamps_offset_length_and_the_twenty_megabyte_cap() {
        let path = temp_file(b"abcdef");
        let past_end = read_slice(&path, 100, 8).unwrap();
        assert_eq!(past_end.offset, 6);
        assert!(past_end.data.is_empty());

        let capped = read_slice(&path, 0, MAX_BYTES + 1).unwrap();
        assert!(capped.clipped);
        assert_eq!(capped.data, b"abcdef");
        let _ = std::fs::remove_file(path);
    }
}

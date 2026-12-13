//! The setup archive appended to the stub executable.
//!
//! ```text
//! [ stub executable (this program) ]
//! [ payload: an LZ4 block or the raw bytes, files concatenated ]
//! [ manifest: names, entries and checksums ]
//! [ trailer: magic, payload offset, manifest offset ]
//! ```
//!
//! `mkinstaller` writes the archive, the stub reads it back from its own file.

use std::fs;
use std::path::Path;

pub const MAGIC: [u8; 8] = *b"ESPSETUP";
pub const FORMAT_VERSION: u32 = 1;
pub const TRAILER_SIZE: u64 = 24;
/// Refuse to expand anything bigger than this; a setup payload is a few
/// megabytes, so a larger value means the file is corrupted or tampered with.
pub const MAX_PAYLOAD: u64 = 1 << 30;

pub const STORED: u8 = 0;
pub const LZ4: u8 = 1;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Entry {
    /// Install path, relative to the install folder, separated by `/`.
    pub path: String,
    pub size: u64,
    pub offset: u64,
    pub crc32: u32,
}

#[derive(Clone, Debug)]
pub struct Manifest {
    pub app_name: String,
    pub version: String,
    pub publisher: String,
    pub homepage: String,
    pub exe_name: String,
    pub compression: u8,
    pub payload_size: u64,
    pub entries: Vec<Entry>,
}

impl Manifest {
    pub fn encode(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(64 + self.entries.len() * 64);
        out.extend_from_slice(&FORMAT_VERSION.to_le_bytes());
        out.push(self.compression);
        out.extend_from_slice(&self.payload_size.to_le_bytes());
        push_string(&mut out, &self.app_name);
        push_string(&mut out, &self.version);
        push_string(&mut out, &self.publisher);
        push_string(&mut out, &self.homepage);
        push_string(&mut out, &self.exe_name);
        out.extend_from_slice(&(self.entries.len() as u32).to_le_bytes());
        for entry in &self.entries {
            push_string(&mut out, &entry.path);
            out.extend_from_slice(&entry.size.to_le_bytes());
            out.extend_from_slice(&entry.offset.to_le_bytes());
            out.extend_from_slice(&entry.crc32.to_le_bytes());
        }
        out
    }

    pub fn decode(bytes: &[u8]) -> Result<Manifest, String> {
        let mut reader = Reader { data: bytes, at: 0 };
        let version = reader.u32()?;
        if version != FORMAT_VERSION {
            return Err(format!(
                "the setup file uses format {version}, but this program understands {FORMAT_VERSION}"
            ));
        }
        let compression = reader.u8()?;
        let payload_size = reader.u64()?;
        let app_name = reader.string()?;
        let version = reader.string()?;
        let publisher = reader.string()?;
        let homepage = reader.string()?;
        let exe_name = reader.string()?;
        let count = reader.u32()? as usize;
        if count > 100_000 {
            return Err("the setup file lists too many files".to_string());
        }
        let mut entries = Vec::with_capacity(count);
        for _ in 0..count {
            let path = reader.string()?;
            let size = reader.u64()?;
            let offset = reader.u64()?;
            let crc32 = reader.u32()?;
            entries.push(Entry {
                path,
                size,
                offset,
                crc32,
            });
        }
        if !reader.at_end() {
            return Err("the setup manifest has trailing data".to_string());
        }
        Ok(Manifest {
            app_name,
            version,
            publisher,
            homepage,
            exe_name,
            compression,
            payload_size,
            entries,
        })
    }
}

/// One setup file, opened: its manifest and its expanded payload.
pub struct Archive {
    pub manifest: Manifest,
    pub payload: Vec<u8>,
}

pub fn read(path: &Path) -> Result<Archive, String> {
    let bytes = fs::read(path).map_err(|error| format!("cannot read {}: {error}", path.display()))?;
    read_bytes(&bytes)
}

pub fn read_bytes(bytes: &[u8]) -> Result<Archive, String> {
    let length = bytes.len() as u64;
    if length < TRAILER_SIZE {
        return Err("the file has no ESP setup payload".to_string());
    }
    let trailer = &bytes[(length - TRAILER_SIZE) as usize..];
    if trailer[..8] != MAGIC {
        return Err("the file has no ESP setup payload".to_string());
    }
    let payload_offset = u64::from_le_bytes(trailer[8..16].try_into().expect("eight bytes"));
    let manifest_offset = u64::from_le_bytes(trailer[16..24].try_into().expect("eight bytes"));
    if payload_offset > manifest_offset || manifest_offset > length - TRAILER_SIZE {
        return Err("the setup file is corrupted".to_string());
    }

    let manifest = Manifest::decode(&bytes[manifest_offset as usize..(length - TRAILER_SIZE) as usize])?;
    if manifest.payload_size > MAX_PAYLOAD {
        return Err("the setup payload is implausibly large".to_string());
    }

    let stored = &bytes[payload_offset as usize..manifest_offset as usize];
    let payload = match manifest.compression {
        STORED => {
            if stored.len() as u64 != manifest.payload_size {
                return Err("the setup payload has the wrong size".to_string());
            }
            stored.to_vec()
        }
        LZ4 => crate::lz4::decompress(stored, manifest.payload_size as usize)?,
        other => return Err(format!("the setup file uses unknown compression {other}")),
    };

    let mut offset = 0u64;
    for entry in &manifest.entries {
        if !is_safe_relative(&entry.path) {
            return Err(format!("the setup file has an unsafe path: {}", entry.path));
        }
        if manifest.payload_size > 0 {
            if entry.offset != offset {
                return Err("the setup manifest offsets are inconsistent".to_string());
            }
            offset = offset
                .checked_add(entry.size)
                .ok_or_else(|| "the setup manifest sizes overflow".to_string())?;
        }
    }
    if manifest.payload_size > 0 && offset != manifest.payload_size {
        return Err("the setup manifest does not describe the whole payload".to_string());
    }

    Ok(Archive { manifest, payload })
}

/// Append the archive to `stub` and return the finished executable.
pub fn build(stub: &[u8], stored_payload: &[u8], manifest: &Manifest) -> Vec<u8> {
    let mut out = Vec::with_capacity(stub.len() + stored_payload.len() + 1024);
    out.extend_from_slice(stub);
    let payload_offset = out.len() as u64;
    out.extend_from_slice(stored_payload);
    let manifest_offset = out.len() as u64;
    out.extend_from_slice(&manifest.encode());
    out.extend_from_slice(&MAGIC);
    out.extend_from_slice(&payload_offset.to_le_bytes());
    out.extend_from_slice(&manifest_offset.to_le_bytes());
    out
}

/// Paths in the manifest never leave the install folder.
fn is_safe_relative(path: &str) -> bool {
    !path.is_empty()
        && !path.starts_with('/')
        && !path.contains('\\')
        && !path.contains(':')
        && path
            .split('/')
            .all(|part| !part.is_empty() && part != "." && part != "..")
}

fn push_string(out: &mut Vec<u8>, value: &str) {
    out.extend_from_slice(&(value.len().min(u16::MAX as usize) as u16).to_le_bytes());
    out.extend_from_slice(&value.as_bytes()[..value.len().min(u16::MAX as usize)]);
}

struct Reader<'a> {
    data: &'a [u8],
    at: usize,
}

impl<'a> Reader<'a> {
    fn bytes(&mut self, count: usize) -> Result<&'a [u8], String> {
        let end = self
            .at
            .checked_add(count)
            .ok_or_else(|| "the setup manifest is truncated".to_string())?;
        if end > self.data.len() {
            return Err("the setup manifest is truncated".to_string());
        }
        let slice = &self.data[self.at..end];
        self.at = end;
        Ok(slice)
    }

    fn u8(&mut self) -> Result<u8, String> {
        Ok(self.bytes(1)?[0])
    }

    fn u16(&mut self) -> Result<u16, String> {
        Ok(u16::from_le_bytes(self.bytes(2)?.try_into().expect("two bytes")))
    }

    fn u32(&mut self) -> Result<u32, String> {
        Ok(u32::from_le_bytes(self.bytes(4)?.try_into().expect("four bytes")))
    }

    fn u64(&mut self) -> Result<u64, String> {
        Ok(u64::from_le_bytes(self.bytes(8)?.try_into().expect("eight bytes")))
    }

    fn string(&mut self) -> Result<String, String> {
        let length = self.u16()? as usize;
        let raw = self.bytes(length)?;
        String::from_utf8(raw.to_vec()).map_err(|_| "the setup manifest is not UTF-8".to_string())
    }

    fn at_end(&self) -> bool {
        self.at == self.data.len()
    }
}

/// CRC-32 (the usual IEEE polynomial), used to spot damaged payload bytes.
pub fn crc32(data: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for byte in data {
        crc ^= *byte as u32;
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
        }
    }
    !crc
}

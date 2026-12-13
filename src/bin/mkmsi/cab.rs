//! A minimal cabinet writer: one folder, no compression.
//!
//! The MSI payload is a cabinet stream. The format is small: a header, one
//! folder entry, a file table that names every entry (Windows Installer looks
//! files up by their `File` table key) and the data split into 32 KiB blocks.

pub struct CabEntry<'a> {
    pub name: String,
    pub data: &'a [u8],
}

const HEADER_LEN: usize = 36;
const FOLDER_LEN: usize = 8;
const FILE_ENTRY_LEN: usize = 16;
const BLOCK_LEN: usize = 32_768;
/// 2026-01-01 12:00 in the DOS date/time pair cabinets use.
const DOS_DATE: u16 = ((2026 - 1980) << 9) | (1 << 5) | 1;
const DOS_TIME: u16 = 12 << 11;

pub fn write(entries: &[CabEntry]) -> Vec<u8> {
    let file_table_len: usize = entries
        .iter()
        .map(|entry| FILE_ENTRY_LEN + entry.name.len() + 1)
        .sum();
    let coff_files = HEADER_LEN + FOLDER_LEN;
    let coff_cab_start = coff_files + file_table_len;

    let mut folder = Vec::new();
    for entry in entries {
        folder.extend_from_slice(entry.data);
    }

    let block_count = folder.len().div_ceil(BLOCK_LEN);
    let mut data_len = 8; // terminating, empty CFDATA
    for index in 0..block_count {
        let start = index * BLOCK_LEN;
        data_len += 8 + (folder.len() - start).min(BLOCK_LEN);
    }

    let mut out = Vec::with_capacity(coff_cab_start + data_len);
    out.extend_from_slice(b"MSCF");
    out.extend_from_slice(&0u32.to_le_bytes()); // reserved
    out.extend_from_slice(&((coff_cab_start + data_len) as u32).to_le_bytes()); // cbCabinet
    out.extend_from_slice(&0u32.to_le_bytes()); // reserved
    out.extend_from_slice(&(coff_files as u32).to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes()); // reserved
    out.push(3); // version minor
    out.push(1); // version major
    out.extend_from_slice(&1u16.to_le_bytes()); // folders
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes()); // files
    out.extend_from_slice(&0u16.to_le_bytes()); // flags
    out.extend_from_slice(&0u16.to_le_bytes()); // set id
    out.extend_from_slice(&0u16.to_le_bytes()); // cabinet index

    out.extend_from_slice(&(coff_cab_start as u32).to_le_bytes());
    out.extend_from_slice(&(block_count as u16).to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes()); // no compression

    let mut offset = 0u32;
    for entry in entries {
        out.extend_from_slice(&(entry.data.len() as u32).to_le_bytes());
        out.extend_from_slice(&offset.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes()); // folder index
        out.extend_from_slice(&DOS_DATE.to_le_bytes());
        out.extend_from_slice(&DOS_TIME.to_le_bytes());
        out.extend_from_slice(&0x20u16.to_le_bytes()); // archive
        out.extend_from_slice(entry.name.as_bytes());
        out.push(0);
        offset += entry.data.len() as u32;
    }

    for index in 0..block_count {
        let start = index * BLOCK_LEN;
        let len = (folder.len() - start).min(BLOCK_LEN);
        out.extend_from_slice(&0u32.to_le_bytes()); // checksum unused
        out.extend_from_slice(&(len as u16).to_le_bytes());
        out.extend_from_slice(&(len as u16).to_le_bytes());
        out.extend_from_slice(&folder[start..start + len]);
    }
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());

    out
}

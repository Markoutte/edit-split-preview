//! Per-document footnotes and their voice recordings.
//!
//! Footnotes live in the application state directory, keyed by the document's
//! path (or its temporary draft path while the document is unsaved). The JSON
//! payload mirrors the fields used by text-viewer's document comments so that
//! exported Markdown can be imported and exported in the same shape.

use std::collections::HashSet;
use std::fs;
use std::io::{Cursor, Read, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

use crate::files;

const STORE_VERSION: u64 = 1;
const MAX_AUDIO_BYTES: usize = 64 * 1024 * 1024;
const MAX_EXPORT_AUDIO_FILES: usize = 200;
const MAX_ARCHIVE_ENTRIES: usize = 5000;
const MAX_ARCHIVE_BYTES: u64 = 512 * 1024 * 1024;

fn footnotes_dir() -> Option<PathBuf> {
    // `drafts_dir` is already `<state>/drafts`; keep footnotes next to it.
    files::drafts_dir()?
        .parent()
        .map(|dir| dir.join("footnotes"))
}

fn store_path() -> Option<PathBuf> {
    footnotes_dir().map(|dir| dir.join("footnotes.json"))
}

fn audio_dir() -> Option<PathBuf> {
    footnotes_dir().map(|dir| dir.join("audio"))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn empty_store() -> Value {
    json!({ "version": STORE_VERSION, "documents": {} })
}

fn load_store() -> Value {
    let Some(path) = store_path() else {
        return empty_store();
    };
    let Ok(text) = fs::read_to_string(&path) else {
        return empty_store();
    };
    let Ok(value) = serde_json::from_str::<Value>(&text) else {
        return empty_store();
    };
    if value
        .get("documents")
        .map(Value::is_object)
        .unwrap_or(false)
    {
        value
    } else {
        empty_store()
    }
}

fn write_store(store: &Value) -> Result<(), String> {
    let path = store_path().ok_or_else(|| "No state folder for footnotes".to_string())?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let text = serde_json::to_string_pretty(store).map_err(|error| error.to_string())?;
    fs::write(&path, format!("{text}\n")).map_err(|error| error.to_string())
}

fn sha256_hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(digest.len() * 2);
    for byte in digest {
        out.push(DIGITS[(byte >> 4) as usize] as char);
        out.push(DIGITS[(byte & 0x0f) as usize] as char);
    }
    out
}

/// SHA-256 of the saved file bytes, plus a hash of the current editor text.
/// The bytes hash matches text-viewer's `document_hashes.content_hash`, so the
/// same document can be recognized after its path changes.
pub fn document_fingerprint(path: &str, text: &str) -> Value {
    let text_hash = sha256_hex(text.as_bytes());
    let mut file_hash = None;
    let mut size = None;
    let path = path.trim();
    if !path.is_empty() {
        let path = PathBuf::from(path);
        if path.is_file() {
            if let Ok(bytes) = fs::read(&path) {
                file_hash = Some(sha256_hex(&bytes));
                size = Some(bytes.len());
            }
        }
    }
    let content_hash = file_hash.clone().unwrap_or_else(|| text_hash.clone());
    json!({
        "contentHash": content_hash,
        "textHash": text_hash,
        "hashAlgorithm": "sha256",
        "hashSource": if file_hash.is_some() { "file" } else { "text" },
        "size": size.unwrap_or(text.len()),
    })
}

/// Return the footnote list stored for one document key.
pub fn load_document(key: &str) -> Value {
    load_store()
        .get("documents")
        .and_then(Value::as_object)
        .and_then(|documents| documents.get(key))
        .and_then(|document| document.get("footnotes"))
        .cloned()
        .filter(Value::is_array)
        .unwrap_or_else(|| json!([]))
}

/// Replace the footnote list for one document and drop voice files that are no
/// longer referenced by any stored document.
pub fn save_document(key: &str, name: &str, path: &str, footnotes: &Value) -> Result<(), String> {
    if key.trim().is_empty() {
        return Err("Missing document key".to_string());
    }
    if !footnotes.is_array() {
        return Err("Invalid footnote list".to_string());
    }
    let mut store = load_store();
    let documents = store
        .get_mut("documents")
        .and_then(Value::as_object_mut)
        .ok_or_else(|| "Invalid footnote store".to_string())?;
    documents.insert(
        key.to_string(),
        json!({
            "name": name,
            "path": path,
            "updatedAt": now_ms(),
            "footnotes": footnotes,
        }),
    );
    write_store(&store)?;
    gc_audio(&store);
    Ok(())
}

/// Move footnotes when Save As changes the document key. Existing footnotes
/// at the destination are kept and merged by id.
pub fn move_document(from: &str, to: &str) -> Result<(), String> {
    if from == to || from.trim().is_empty() || to.trim().is_empty() {
        return Ok(());
    }
    let mut store = load_store();
    let Some(mut source) = store
        .get("documents")
        .and_then(Value::as_object)
        .and_then(|documents| documents.get(from))
        .cloned()
    else {
        return Ok(());
    };
    if let Some(target) = store
        .get("documents")
        .and_then(Value::as_object)
        .and_then(|documents| documents.get(to))
        .cloned()
    {
        let mut merged = Vec::new();
        let mut seen = HashSet::new();
        for list in [source.get("footnotes"), target.get("footnotes")] {
            let Some(items) = list.and_then(Value::as_array) else {
                continue;
            };
            for item in items {
                let key = item
                    .get("id")
                    .map(Value::to_string)
                    .unwrap_or_else(|| item.to_string());
                if seen.insert(key) {
                    merged.push(item.clone());
                }
            }
        }
        source["footnotes"] = Value::Array(merged);
    }
    let documents = store
        .get_mut("documents")
        .and_then(Value::as_object_mut)
        .ok_or_else(|| "Invalid footnote store".to_string())?;
    documents.insert(to.to_string(), source);
    documents.remove(from);
    write_store(&store)
}

fn safe_part(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 160
        && !value.starts_with('.')
        && !value.contains("..")
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

fn extension_for_mime(mime: &str) -> &'static str {
    match mime
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase()
        .as_str()
    {
        "audio/mp4" | "audio/m4a" | "audio/x-m4a" => "m4a",
        "audio/webm" => "webm",
        "audio/ogg" | "audio/opus" => "ogg",
        "audio/wav" | "audio/x-wav" | "audio/wave" => "wav",
        "audio/mpeg" | "audio/mp3" => "mp3",
        _ => "bin",
    }
}

fn mime_for_file(file: &str) -> &'static str {
    let extension = Path::new(file)
        .extension()
        .map(|ext| ext.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    match extension.as_str() {
        "m4a" | "mp4" => "audio/mp4",
        "webm" => "audio/webm",
        "ogg" | "oga" | "opus" => "audio/ogg",
        "wav" => "audio/wav",
        "mp3" => "audio/mpeg",
        _ => "application/octet-stream",
    }
}

fn decode_audio(data: &str) -> Result<Vec<u8>, String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data.trim())
        .map_err(|error| error.to_string())?;
    if bytes.is_empty() {
        return Err("The recording is empty".to_string());
    }
    if bytes.len() > MAX_AUDIO_BYTES {
        return Err("The recording is too large".to_string());
    }
    Ok(bytes)
}

/// Store one recorded voice note. `id` is generated by the web UI and is
/// validated here because it becomes the file name.
pub fn save_audio(id: &str, mime: &str, data: &str) -> Result<Value, String> {
    if !safe_part(id) {
        return Err("Invalid audio id".to_string());
    }
    let bytes = decode_audio(data)?;
    let dir = audio_dir().ok_or_else(|| "No state folder for footnotes".to_string())?;
    fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    let file = format!("{id}.{}", extension_for_mime(mime));
    fs::write(dir.join(&file), &bytes).map_err(|error| error.to_string())?;
    Ok(json!({
        "id": id,
        "file": file,
        "mime": mime,
        "size": bytes.len(),
    }))
}

/// Read a stored voice note as base64 for playback or export.
pub fn load_audio(file: &str) -> Result<Value, String> {
    if !safe_part(file) {
        return Err("Invalid audio file".to_string());
    }
    let path = audio_dir()
        .ok_or_else(|| "No state folder for footnotes".to_string())?
        .join(file);
    let bytes = fs::read(&path).map_err(|error| error.to_string())?;
    if bytes.len() > MAX_AUDIO_BYTES {
        return Err("The recording is too large".to_string());
    }
    Ok(json!({
        "file": file,
        "mime": mime_for_file(file),
        "data": base64::engine::general_purpose::STANDARD.encode(bytes),
    }))
}

fn referenced_audio_files(store: &Value) -> HashSet<String> {
    let mut referenced = HashSet::new();
    let Some(documents) = store.get("documents").and_then(Value::as_object) else {
        return referenced;
    };
    for document in documents.values() {
        let Some(footnotes) = document.get("footnotes").and_then(Value::as_array) else {
            continue;
        };
        for footnote in footnotes {
            let Some(audios) = footnote.get("audios").and_then(Value::as_array) else {
                continue;
            };
            for audio in audios {
                if let Some(file) = audio.get("file").and_then(Value::as_str) {
                    if safe_part(file) {
                        referenced.insert(file.to_string());
                    }
                }
            }
        }
    }
    referenced
}

fn gc_audio(store: &Value) {
    let Some(dir) = audio_dir() else {
        return;
    };
    let Ok(entries) = fs::read_dir(&dir) else {
        return;
    };
    let referenced = referenced_audio_files(store);
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if !referenced.contains(&name) {
            let _ = fs::remove_file(path);
        }
    }
}

/// The folder written next to an exported footnotes Markdown file. Its audio
/// files are referenced from optional `esp-footnote` metadata comments.
pub fn export_audio_dir(path: &Path) -> PathBuf {
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    let stem = path
        .file_stem()
        .map(|stem| stem.to_string_lossy().into_owned())
        .unwrap_or_else(|| "Footnotes".to_string());
    parent.join(format!("{stem}.footnotes-audio"))
}

/// Write a ZIP export containing text-viewer-compatible `Footnotes.md`, a
/// `manifest.json` with document fingerprints/keywords, and optional voice
/// recordings under `audio/`.
pub fn write_export_archive(
    path: &Path,
    text: &str,
    manifest: &Value,
    files: &Value,
) -> Result<(), String> {
    let items = files.as_array().cloned().unwrap_or_default();
    if items.len() > MAX_EXPORT_AUDIO_FILES {
        return Err("Too many audio files to export".to_string());
    }
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
    writer
        .start_file("Footnotes.md", options)
        .map_err(|error| error.to_string())?;
    writer
        .write_all(text.as_bytes())
        .map_err(|error| error.to_string())?;
    let manifest_text =
        serde_json::to_string_pretty(manifest).map_err(|error| error.to_string())?;
    writer
        .start_file("manifest.json", options)
        .map_err(|error| error.to_string())?;
    writer
        .write_all(manifest_text.as_bytes())
        .map_err(|error| error.to_string())?;
    writer.write_all(b"\n").map_err(|error| error.to_string())?;
    for item in items {
        let file = item
            .get("file")
            .and_then(Value::as_str)
            .ok_or_else(|| "Audio export is missing a file name".to_string())?;
        if !safe_part(file) {
            return Err(format!("Invalid audio file name: {file}"));
        }
        let data = item
            .get("data")
            .and_then(Value::as_str)
            .ok_or_else(|| "Audio export is missing data".to_string())?;
        let bytes = decode_audio(data)?;
        writer
            .start_file(format!("audio/{file}"), options)
            .map_err(|error| error.to_string())?;
        writer
            .write_all(&bytes)
            .map_err(|error| error.to_string())?;
    }
    let cursor = writer.finish().map_err(|error| error.to_string())?;
    fs::write(path, cursor.into_inner()).map_err(|error| error.to_string())
}

fn read_zip_export(bytes: &[u8]) -> Result<Value, String> {
    let mut archive = ZipArchive::new(Cursor::new(bytes)).map_err(|error| error.to_string())?;
    if archive.len() > MAX_ARCHIVE_ENTRIES {
        return Err("The archive contains too many entries".to_string());
    }
    let mut text: Option<String> = None;
    let mut manifest = Value::Null;
    let mut audio_files = Vec::new();
    let mut total = 0u64;
    for index in 0..archive.len() {
        let mut entry = archive.by_index(index).map_err(|error| error.to_string())?;
        if entry.is_dir() {
            continue;
        }
        let name = entry.name().replace('\\', "/");
        if name.contains("..") || name.starts_with('/') {
            continue;
        }
        total = total.saturating_add(entry.size());
        if total > MAX_ARCHIVE_BYTES {
            return Err("The archive is too large".to_string());
        }
        let mut data = Vec::new();
        entry
            .read_to_end(&mut data)
            .map_err(|error| error.to_string())?;
        if data.len() as u64 > MAX_ARCHIVE_BYTES {
            return Err("The archive entry is too large".to_string());
        }
        if name == "manifest.json" {
            manifest = serde_json::from_slice::<Value>(&data).unwrap_or(Value::Null);
        } else if name == "Footnotes.md"
            || (text.is_none() && name.ends_with(".md") && !name.contains('/'))
        {
            text = Some(String::from_utf8_lossy(&data).into_owned());
        } else if let Some(file) = name.strip_prefix("audio/") {
            if file.is_empty()
                || file.contains('/')
                || !safe_part(file)
                || audio_files.len() >= MAX_EXPORT_AUDIO_FILES
                || data.is_empty()
                || data.len() > MAX_AUDIO_BYTES
            {
                continue;
            }
            audio_files.push(json!({
                "file": file,
                "mime": mime_for_file(file),
                "data": base64::engine::general_purpose::STANDARD.encode(&data),
            }));
        }
    }
    Ok(json!({
        "format": "zip",
        "text": text.unwrap_or_default(),
        "manifest": manifest,
        "audioDir": Value::Null,
        "audioFiles": audio_files,
    }))
}

fn read_plain_export_bundle(path: &Path) -> Result<Value, String> {
    let text = fs::read_to_string(path).map_err(|error| error.to_string())?;
    let dir = export_audio_dir(path);
    let mut audio_files = Vec::new();
    let mut audio_dir_name = Value::Null;
    if dir.is_dir() {
        audio_dir_name = json!(dir
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default());
        let mut paths = fs::read_dir(&dir)
            .map_err(|error| error.to_string())?
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| path.is_file())
            .collect::<Vec<_>>();
        paths.sort();
        for file in paths {
            let Some(name) = file
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
            else {
                continue;
            };
            if !safe_part(&name) || audio_files.len() >= MAX_EXPORT_AUDIO_FILES {
                continue;
            }
            let Ok(bytes) = fs::read(&file) else {
                continue;
            };
            if bytes.is_empty() || bytes.len() > MAX_AUDIO_BYTES {
                continue;
            }
            audio_files.push(json!({
                "file": name,
                "mime": mime_for_file(&name),
                "data": base64::engine::general_purpose::STANDARD.encode(bytes),
            }));
        }
    }
    Ok(json!({
        "format": "markdown",
        "text": text,
        "manifest": Value::Null,
        "audioDir": audio_dir_name,
        "audioFiles": audio_files,
    }))
}

/// Read either a new ZIP export or an old plain Markdown export (with its
/// sibling audio folder), so existing footnote archives keep importing.
pub fn read_export_bundle(path: &Path) -> Result<Value, String> {
    let data = fs::read(path).map_err(|error| error.to_string())?;
    let is_zip = data.starts_with(b"PK\x03\x04")
        || data.starts_with(b"PK\x05\x06")
        || data.starts_with(b"PK\x07\x08");
    let mut bundle = if is_zip {
        read_zip_export(&data)?
    } else {
        read_plain_export_bundle(path)?
    };
    if let Some(object) = bundle.as_object_mut() {
        object.insert("path".to_string(), json!(path.to_string_lossy()));
        object.insert(
            "name".to_string(),
            json!(path
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_default()),
        );
    }
    Ok(bundle)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn audio_extensions_follow_mime_types() {
        assert_eq!(extension_for_mime("audio/mp4"), "m4a");
        assert_eq!(extension_for_mime("audio/webm;codecs=opus"), "webm");
        assert_eq!(extension_for_mime("audio/ogg"), "ogg");
        assert_eq!(extension_for_mime("audio/wav"), "wav");
        assert_eq!(mime_for_file("voice.m4a"), "audio/mp4");
        assert_eq!(mime_for_file("voice.webm"), "audio/webm");
    }

    #[test]
    fn audio_file_names_are_restricted() {
        assert!(safe_part("audio-123.m4a"));
        assert!(safe_part("fn_abc-1"));
        assert!(!safe_part("../secret"));
        assert!(!safe_part("a/b"));
        assert!(!safe_part(""));
        assert!(!safe_part(".hidden"));
    }

    #[test]
    fn referenced_audio_is_collected_from_documents() {
        let store = json!({
            "documents": {
                "a": { "footnotes": [
                    { "audios": [ { "file": "one.m4a" }, { "file": "two.m4a" } ] }
                ] },
                "b": { "footnotes": [
                    { "audios": [ { "file": "two.m4a" }, { "file": "three.webm" } ] }
                ] }
            }
        });
        let referenced = referenced_audio_files(&store);
        assert_eq!(referenced.len(), 3);
        assert!(referenced.contains("one.m4a"));
        assert!(referenced.contains("three.webm"));
    }

    #[test]
    fn export_bundle_round_trips_text_and_audio() {
        let directory = tempfile::tempdir().unwrap();
        let archive = directory.path().join("Footnotes.zip");
        let data = base64::engine::general_purpose::STANDARD.encode(b"voice-bytes");
        let files = json!([
            { "file": "voice.m4a", "mime": "audio/mp4", "data": data }
        ]);
        let manifest = json!({
            "format": "esp-footnotes",
            "version": 2,
            "documents": [{ "contentHash": "abc", "keywords": ["voice", "notes"] }],
        });
        write_export_archive(&archive, "# Footnotes\n", &manifest, &files).unwrap();
        let bytes = fs::read(&archive).unwrap();
        assert!(bytes.starts_with(b"PK\x03\x04"));
        let mut zip = ZipArchive::new(Cursor::new(bytes)).unwrap();
        let mut names = Vec::new();
        for index in 0..zip.len() {
            names.push(zip.by_index(index).unwrap().name().to_string());
        }
        names.sort();
        assert_eq!(
            names,
            vec!["Footnotes.md", "audio/voice.m4a", "manifest.json"]
        );

        let bundle = read_export_bundle(&archive).unwrap();
        assert_eq!(bundle["format"], "zip");
        assert_eq!(bundle["text"], "# Footnotes\n");
        assert_eq!(bundle["manifest"]["documents"][0]["contentHash"], "abc");
        assert_eq!(bundle["audioFiles"][0]["file"], "voice.m4a");
        assert_eq!(bundle["audioFiles"][0]["mime"], "audio/mp4");
        assert_eq!(bundle["audioFiles"][0]["data"], data);
    }

    #[test]
    fn document_fingerprint_hashes_file_bytes_and_editor_text() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("notes.md");
        fs::write(&path, b"file body").unwrap();
        let fingerprint = document_fingerprint(path.to_string_lossy().as_ref(), "editor body");
        assert_eq!(fingerprint["hashAlgorithm"], "sha256");
        assert_eq!(fingerprint["hashSource"], "file");
        assert_eq!(fingerprint["contentHash"].as_str().unwrap().len(), 64);
        assert_ne!(fingerprint["contentHash"], fingerprint["textHash"]);

        let text_only = document_fingerprint("", "editor body");
        assert_eq!(text_only["hashSource"], "text");
        assert_eq!(text_only["contentHash"], text_only["textHash"]);
    }
}

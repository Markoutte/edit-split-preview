//! Packs the ESP Windows setup executable.
//!
//! The setup is one self-contained `.exe`: the `esp-setup` stub, an
//! LZ4-compressed payload and a manifest. The same stub also runs as the
//! uninstaller, so the packer builds that first (stub + manifest, no payload)
//! and installs it as `uninstall.exe`.
//!
//! Used by `dist/build-windows.ps1`; it is a build tool, not part of ESP.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

#[path = "esp-setup/archive.rs"]
mod archive;
#[path = "esp-setup/lz4.rs"]
mod lz4;

use archive::{Entry, Manifest};

const USAGE: &str = "\
mkinstaller - pack the ESP Windows setup executable

    mkinstaller --stub FILE --out FILE --exe FILE --assets DIR --version V
                [--name NAME] [--publisher TEXT] [--homepage URL]
                [--extra FILE]... [--selftest]

    --stub FILE       esp-setup.exe built with the `installer` feature
    --out FILE        setup executable to write
    --exe FILE        the compiled esp.exe to install
    --assets DIR      web assets, installed as <install folder>/assets
    --version V       application version, shown by the setup
    --name NAME       application name (default: ESP)
    --publisher TEXT  publisher shown in Settings > Apps
    --homepage URL    project page shown by the setup
    --extra FILE      another file to install at the top level; repeatable
    --selftest        round-trip the LZ4 codec and exit
";

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("error: {message}");
            ExitCode::FAILURE
        }
    }
}

fn run() -> Result<(), String> {
    let args = match Args::parse()? {
        Some(args) => args,
        None => return Ok(()),
    };
    if args.selftest {
        return selftest();
    }
    pack(&args)
}

struct Args {
    stub: PathBuf,
    out: PathBuf,
    exe: PathBuf,
    assets: PathBuf,
    version: String,
    name: String,
    publisher: String,
    homepage: String,
    extras: Vec<PathBuf>,
    selftest: bool,
}

impl Args {
    fn parse() -> Result<Option<Args>, String> {
        let mut stub = None;
        let mut out = None;
        let mut exe = None;
        let mut assets = None;
        let mut version = None;
        let mut name = "ESP".to_string();
        let mut publisher = "ESP contributors".to_string();
        let mut homepage = "https://github.com/Markoutte/edit-split-preview".to_string();
        let mut extras = Vec::new();
        let mut selftest = false;

        let mut items = std::env::args().skip(1);
        while let Some(item) = items.next() {
            let mut value = |flag: &str| {
                items
                    .next()
                    .ok_or_else(|| format!("{flag} needs a value"))
            };
            match item.as_str() {
                "--help" | "-h" | "/?" => {
                    print!("{USAGE}");
                    return Ok(None);
                }
                "--selftest" => selftest = true,
                "--stub" => stub = Some(PathBuf::from(value("--stub")?)),
                "--out" => out = Some(PathBuf::from(value("--out")?)),
                "--exe" => exe = Some(PathBuf::from(value("--exe")?)),
                "--assets" => assets = Some(PathBuf::from(value("--assets")?)),
                "--version" => version = Some(value("--version")?),
                "--name" => name = value("--name")?,
                "--publisher" => publisher = value("--publisher")?,
                "--homepage" => homepage = value("--homepage")?,
                "--extra" => extras.push(PathBuf::from(value("--extra")?)),
                other => return Err(format!("unknown argument: {other}")),
            }
        }

        if selftest {
            return Ok(Some(Args {
                stub: PathBuf::new(),
                out: PathBuf::new(),
                exe: PathBuf::new(),
                assets: PathBuf::new(),
                version: String::new(),
                name,
                publisher,
                homepage,
                extras,
                selftest,
            }));
        }

        let require = |value: Option<PathBuf>, flag: &str| {
            value.ok_or_else(|| format!("{flag} is required; run --help for the usage"))
        };
        Ok(Some(Args {
            stub: require(stub, "--stub")?,
            out: require(out, "--out")?,
            exe: require(exe, "--exe")?,
            assets: require(assets, "--assets")?,
            version: version.ok_or("--version is required; run --help for the usage")?,
            name,
            publisher,
            homepage,
            extras,
            selftest,
        }))
    }
}

fn pack(args: &Args) -> Result<(), String> {
    let stub = fs::read(&args.stub)
        .map_err(|error| format!("cannot read the stub {}: {error}", args.stub.display()))?;

    let mut files: Vec<(String, Vec<u8>)> = Vec::new();
    files.push((
        "esp.exe".to_string(),
        fs::read(&args.exe).map_err(|error| format!("cannot read {}: {error}", args.exe.display()))?,
    ));

    let mut assets = Vec::new();
    collect(&args.assets, "", &mut assets)?;
    assets.sort_by(|left, right| left.0.cmp(&right.0));
    for (relative, bytes) in assets {
        files.push((format!("assets/{relative}"), bytes));
    }

    for extra in &args.extras {
        let name = extra
            .file_name()
            .ok_or_else(|| format!("{} has no file name", extra.display()))?
            .to_string_lossy()
            .to_string();
        let bytes =
            fs::read(extra).map_err(|error| format!("cannot read {}: {error}", extra.display()))?;
        files.push((name, bytes));
    }

    for (index, (path, _)) in files.iter().enumerate() {
        if files[..index].iter().any(|(other, _)| other == path) {
            return Err(format!("{path} is packed twice"));
        }
    }

    // The uninstaller is the same stub without a payload. It lists the files
    // it removes but not itself, so it never has to delete a running image.
    let uninstaller = archive::build(
        &stub,
        &[],
        &Manifest {
            app_name: args.name.clone(),
            version: args.version.clone(),
            publisher: args.publisher.clone(),
            homepage: args.homepage.clone(),
            exe_name: "esp.exe".to_string(),
            compression: archive::STORED,
            payload_size: 0,
            entries: files
                .iter()
                .map(|(path, bytes)| Entry {
                    path: path.clone(),
                    size: bytes.len() as u64,
                    offset: 0,
                    crc32: archive::crc32(bytes),
                })
                .collect(),
        },
    );
    files.push(("uninstall.exe".to_string(), uninstaller));

    let mut payload = Vec::new();
    let mut entries = Vec::with_capacity(files.len());
    for (path, bytes) in &files {
        entries.push(Entry {
            path: path.clone(),
            size: bytes.len() as u64,
            offset: payload.len() as u64,
            crc32: archive::crc32(bytes),
        });
        payload.extend_from_slice(bytes);
    }

    let compressed = lz4::compress(&payload);
    let (stored, compression) = if compressed.len() < payload.len() {
        (compressed, archive::LZ4)
    } else {
        (payload.clone(), archive::STORED)
    };

    let manifest = Manifest {
        app_name: args.name.clone(),
        version: args.version.clone(),
        publisher: args.publisher.clone(),
        homepage: args.homepage.clone(),
        exe_name: "esp.exe".to_string(),
        compression,
        payload_size: payload.len() as u64,
        entries,
    };
    let setup = archive::build(&stub, &stored, &manifest);

    if let Some(parent) = args.out.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .map_err(|error| format!("cannot create {}: {error}", parent.display()))?;
        }
    }
    fs::write(&args.out, &setup)
        .map_err(|error| format!("cannot write {}: {error}", args.out.display()))?;
    verify(&args.out, &files, &payload)?;

    let size = setup.len() as f64 / (1024.0 * 1024.0);
    println!(
        "    {} files, {:.1} MiB of files packed into {:.1} MiB ({})",
        files.len(),
        payload.len() as f64 / (1024.0 * 1024.0),
        stored.len() as f64 / (1024.0 * 1024.0),
        if compression == archive::LZ4 {
            "lz4"
        } else {
            "stored"
        }
    );
    println!("    setup: {:.1} MiB", size);
    Ok(())
}

/// Read the finished setup back: the payload has to expand to exactly the
/// files that were packed, and the embedded uninstaller has to be a valid
/// archive without a payload.
fn verify(out: &Path, files: &[(String, Vec<u8>)], payload: &[u8]) -> Result<(), String> {
    let written = archive::read(out).map_err(|error| format!("the setup does not read back: {error}"))?;
    if written.payload != payload {
        return Err("the packed payload does not match the files that went in".to_string());
    }
    if written.manifest.entries.len() != files.len() {
        return Err("the packed file list is incomplete".to_string());
    }
    for (entry, (path, _)) in written.manifest.entries.iter().zip(files) {
        if &entry.path != path {
            return Err(format!("the packed file list lost {path}"));
        }
        let start = entry.offset as usize;
        let end = start + entry.size as usize;
        let slice = written
            .payload
            .get(start..end)
            .ok_or_else(|| format!("{path} is outside the payload"))?;
        if archive::crc32(slice) != entry.crc32 {
            return Err(format!("{path} changed while packing"));
        }
    }

    let uninstaller = files
        .iter()
        .find(|(path, _)| path == "uninstall.exe")
        .map(|(_, bytes)| bytes)
        .ok_or("the uninstaller is missing from the payload")?;
    let inner = archive::read_bytes(uninstaller)
        .map_err(|error| format!("the embedded uninstaller is not readable: {error}"))?;
    if !inner.payload.is_empty() {
        return Err("the embedded uninstaller carries a payload".to_string());
    }
    if inner.manifest.entries.iter().any(|entry| entry.path == "uninstall.exe") {
        return Err("the embedded uninstaller lists itself".to_string());
    }
    if inner.manifest.entries.len() + 1 != files.len() {
        return Err("the uninstaller does not know every installed file".to_string());
    }
    Ok(())
}

fn collect(root: &Path, prefix: &str, out: &mut Vec<(String, Vec<u8>)>) -> Result<(), String> {
    let mut entries = Vec::new();
    for entry in fs::read_dir(root).map_err(|error| format!("cannot list {}: {error}", root.display()))? {
        entries.push(entry.map_err(|error| format!("cannot list {}: {error}", root.display()))?);
    }
    entries.sort_by_key(|entry| entry.file_name());

    for entry in entries {
        let name = entry.file_name().to_string_lossy().to_string();
        let relative = if prefix.is_empty() {
            name
        } else {
            format!("{prefix}/{name}")
        };
        let file_type = entry
            .file_type()
            .map_err(|error| format!("cannot read {}: {error}", entry.path().display()))?;
        if file_type.is_dir() {
            collect(&entry.path(), &relative, out)?;
        } else if file_type.is_file() {
            let bytes = fs::read(entry.path())
                .map_err(|error| format!("cannot read {}: {error}", entry.path().display()))?;
            out.push((relative, bytes));
        }
    }
    Ok(())
}

/// Round-trip the codec over payloads that look like the real ones.
fn selftest() -> Result<(), String> {
    let mut seed = 0x1234_5678u32;
    let mut next = move || {
        seed ^= seed << 13;
        seed ^= seed >> 17;
        seed ^= seed << 5;
        seed
    };

    for size in [0usize, 1, 2, 3, 4, 5, 11, 12, 13, 64, 4096, 65_536, 1 << 20, 3 << 20] {
        let random: Vec<u8> = (0..size).map(|_| (next() & 0xFF) as u8).collect();
        let zeros = vec![0u8; size];
        let text: Vec<u8> = b"the quick brown fox jumps over the lazy dog\n"
            .iter()
            .cycle()
            .take(size)
            .copied()
            .collect();
        for (label, data) in [("random", &random), ("zeros", &zeros), ("text", &text)] {
            let compressed = lz4::compress(data);
            let restored = lz4::decompress(&compressed, data.len())
                .map_err(|error| format!("{label} {size}: {error}"))?;
            if &restored != data {
                return Err(format!("{label} {size} did not survive the round trip"));
            }
            if compressed.len() > data.len() + data.len() / 255 + 16 {
                return Err(format!("{label} {size} compressed data is oversized"));
            }
        }
    }

    let data: Vec<u8> = (0..4096).map(|_| (next() & 0xFF) as u8).collect();
    let compressed = lz4::compress(&data);
    if lz4::decompress(&compressed[..compressed.len() / 2], data.len()).is_ok() {
        return Err("a truncated payload was accepted".to_string());
    }
    if lz4::decompress(&compressed, data.len() + 1).is_ok() {
        return Err("a wrong output size was accepted".to_string());
    }

    println!("lz4 round trip ok");
    Ok(())
}

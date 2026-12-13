//! Builds the ESP Windows installer package (.msi).
//!
//! Nothing external takes part: the database is authored through the Windows
//! Installer API (msi.dll) and the payload is a cabinet this program writes.
//! The package installs per user, without administrator rights, into
//! `%LOCALAPPDATA%\Programs\ESP`, so `msiexec /i` needs no elevation.

mod cab;
mod msi;
mod package;
mod ui;

use std::fs;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use package::{Package, PayloadFile};

const USAGE: &str = "\
mkmsi - build the ESP Windows installer package

    mkmsi --out FILE --exe FILE --assets DIR --version V
          [--name NAME] [--manufacturer TEXT] [--extra FILE]...

    --out FILE         package to write
    --exe FILE         the compiled esp.exe
    --assets DIR       web assets, installed as <install folder>/assets
    --version V        product version, for example 2.2.0
    --name NAME        product name (default: ESP)
    --manufacturer T   publisher shown in Settings > Apps
    --extra FILE       another file to install at the top level; repeatable
";

fn main() -> ExitCode {
    // msi.dll builds the package on top of COM storage, so initialize it the
    // way the Windows Installer expects.
    unsafe {
        let _ = windows::Win32::System::Com::CoInitializeEx(
            None,
            windows::Win32::System::Com::COINIT_APARTMENTTHREADED,
        );
    }
    let code = match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("error: {message}");
            ExitCode::FAILURE
        }
    };
    unsafe {
        windows::Win32::System::Com::CoUninitialize();
    }
    code
}

fn run() -> Result<(), String> {
    let mut args = match Args::parse()? {
        Some(args) => args,
        None => return Ok(()),
    };
    // msi.dll wants a full path for the package itself.
    args.out = absolute(&args.out)?;
    let args = args;

    let mut payload = vec![PayloadFile {
        source: args.exe.clone(),
        install: "esp.exe".to_string(),
    }];
    let mut assets = Vec::new();
    collect(&args.assets, "", &mut assets)?;
    assets.sort_by(|left, right| left.0.cmp(&right.0));
    for (relative, source) in assets {
        payload.push(PayloadFile {
            source,
            install: format!("assets/{relative}"),
        });
    }
    for extra in &args.extras {
        let name = extra
            .file_name()
            .ok_or_else(|| format!("{} has no file name", extra.display()))?
            .to_string_lossy()
            .to_string();
        payload.push(PayloadFile {
            source: extra.clone(),
            install: name,
        });
    }
    payload.sort_by(|left, right| left.install.cmp(&right.install));

    let total: u64 = payload
        .iter()
        .map(|file| fs::metadata(&file.source).map(|meta| meta.len()).unwrap_or(0))
        .sum();

    if let Some(parent) = args.out.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .map_err(|error| format!("cannot create {}: {error}", parent.display()))?;
        }
    }
    let _ = fs::remove_file(&args.out);
    let cab_path = args.out.with_extension("cab.tmp");

    let package = Package {
        name: args.name,
        version: args.version,
        manufacturer: args.manufacturer,
        payload,
    };
    let result = package.write(&args.out, &cab_path);
    let _ = fs::remove_file(&cab_path);
    result?;

    let size = fs::metadata(&args.out)
        .map_err(|error| format!("cannot read {}: {error}", args.out.display()))?
        .len();
    println!(
        "    {:.1} MiB of files in a {:.1} MiB package",
        total as f64 / (1024.0 * 1024.0),
        size as f64 / (1024.0 * 1024.0)
    );
    Ok(())
}

fn absolute(path: &Path) -> Result<PathBuf, String> {
    if path.is_absolute() {
        return Ok(path.to_path_buf());
    }
    let current =
        std::env::current_dir().map_err(|error| format!("cannot read the working directory: {error}"))?;
    Ok(current.join(path))
}

struct Args {
    out: PathBuf,
    exe: PathBuf,
    assets: PathBuf,
    version: String,
    name: String,
    manufacturer: String,
    extras: Vec<PathBuf>,
}

impl Args {
    fn parse() -> Result<Option<Args>, String> {
        let mut out = None;
        let mut exe = None;
        let mut assets = None;
        let mut version = None;
        let mut name = "ESP".to_string();
        let mut manufacturer = "ESP contributors".to_string();
        let mut extras = Vec::new();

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
                "--out" => out = Some(PathBuf::from(value("--out")?)),
                "--exe" => exe = Some(PathBuf::from(value("--exe")?)),
                "--assets" => assets = Some(PathBuf::from(value("--assets")?)),
                "--version" => version = Some(value("--version")?),
                "--name" => name = value("--name")?,
                "--manufacturer" => manufacturer = value("--manufacturer")?,
                "--extra" => extras.push(PathBuf::from(value("--extra")?)),
                other => return Err(format!("unknown argument: {other}")),
            }
        }

        let required = |value: Option<PathBuf>, flag: &str| {
            value.ok_or_else(|| format!("{flag} is required; run --help for the usage"))
        };
        Ok(Some(Args {
            out: required(out, "--out")?,
            exe: required(exe, "--exe")?,
            assets: required(assets, "--assets")?,
            version: version.ok_or("--version is required; run --help for the usage")?,
            name,
            manufacturer,
            extras,
        }))
    }
}

fn collect(root: &Path, prefix: &str, out: &mut Vec<(String, PathBuf)>) -> Result<(), String> {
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
            out.push((relative, entry.path()));
        }
    }
    Ok(())
}

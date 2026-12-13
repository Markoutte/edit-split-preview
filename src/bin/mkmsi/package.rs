//! The tables of the ESP package: directories, files, the payload cabinet,
//! the Start Menu shortcut, the "Open with" entries and the install sequences.
//!
//! Everything is expressed the way Windows Installer expects it: a directory
//! tree, one component per file, one feature that owns them all, a cabinet
//! that carries the payload, and the standard action sequences.

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use crate::cab::{self, CabEntry};
use crate::msi::{set_number, set_stream, set_string, Database};

/// Stable upgrade code: every version of ESP shares it, so a newer package
/// replaces an older one instead of installing next to it.
pub const UPGRADE_CODE: &str = "{3D5C9A21-7B4E-42F8-9C1D-6A8E2B4F7D90}";

const FEATURE: &str = "Complete";
const CAB_STREAM: &str = "data.cab";
const REGISTRY_COMPONENT: &str = "cmp_registry";
const UPGRADE_PROPERTY: &str = "ESP_UPGRADE_DETECTED";
const DOWNGRADE_PROPERTY: &str = "ESP_DOWNGRADE_DETECTED";

/// The document types ESP offers in the "Open with" menu. These mirror
/// install.ps1 and the setup executable.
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

const OPEN_WITH_TYPES: [&str; 10] = [
    ".md", ".markdown", ".csv", ".tsv", ".tab", ".dot", ".gv", ".todotxt", ".todo", ".txt",
];

const SCHEMAS: &[&str] = &[
    "CREATE TABLE `Component` (`Component` CHAR(72) NOT NULL, `ComponentId` CHAR(38), `Directory_` CHAR(72) NOT NULL, `Attributes` SHORT NOT NULL, `Condition` CHAR(255), `KeyPath` CHAR(72) PRIMARY KEY `Component`)",
    "CREATE TABLE `Directory` (`Directory` CHAR(72) NOT NULL, `Directory_Parent` CHAR(72), `DefaultDir` CHAR(255) NOT NULL PRIMARY KEY `Directory`)",
    "CREATE TABLE `Feature` (`Feature` CHAR(38) NOT NULL, `Feature_Parent` CHAR(38), `Title` CHAR(64), `Description` CHAR(255), `Display` SHORT, `Level` SHORT NOT NULL, `Directory_` CHAR(72), `Attributes` SHORT NOT NULL PRIMARY KEY `Feature`)",
    "CREATE TABLE `FeatureComponents` (`Feature_` CHAR(38) NOT NULL, `Component_` CHAR(72) NOT NULL PRIMARY KEY `Feature_`, `Component_`)",
    "CREATE TABLE `File` (`File` CHAR(72) NOT NULL, `Component_` CHAR(72) NOT NULL, `FileName` CHAR(255) NOT NULL, `FileSize` LONG NOT NULL, `Version` CHAR(72), `Language` CHAR(20), `Attributes` SHORT, `Sequence` SHORT NOT NULL PRIMARY KEY `File`)",
    "CREATE TABLE `InstallExecuteSequence` (`Action` CHAR(72) NOT NULL, `Condition` CHAR(255), `Sequence` SHORT NOT NULL PRIMARY KEY `Action`)",
    "CREATE TABLE `InstallUISequence` (`Action` CHAR(72) NOT NULL, `Condition` CHAR(255), `Sequence` SHORT NOT NULL PRIMARY KEY `Action`)",
    "CREATE TABLE `AdminExecuteSequence` (`Action` CHAR(72) NOT NULL, `Condition` CHAR(255), `Sequence` SHORT NOT NULL PRIMARY KEY `Action`)",
    "CREATE TABLE `AdminUISequence` (`Action` CHAR(72) NOT NULL, `Condition` CHAR(255), `Sequence` SHORT NOT NULL PRIMARY KEY `Action`)",
    "CREATE TABLE `AdvtExecuteSequence` (`Action` CHAR(72) NOT NULL, `Condition` CHAR(255), `Sequence` SHORT NOT NULL PRIMARY KEY `Action`)",
    "CREATE TABLE `LaunchCondition` (`Condition` CHAR(255) NOT NULL, `Description` CHAR(255) NOT NULL PRIMARY KEY `Condition`)",
    "CREATE TABLE `Media` (`DiskId` SHORT NOT NULL, `LastSequence` SHORT NOT NULL, `DiskPrompt` CHAR(64), `Cabinet` CHAR(255), `VolumeLabel` CHAR(32), `Source` CHAR(72) PRIMARY KEY `DiskId`)",
    "CREATE TABLE `Property` (`Property` CHAR(72) NOT NULL, `Value` CHAR(0) NOT NULL LOCALIZABLE PRIMARY KEY `Property`)",
    "CREATE TABLE `Registry` (`Registry` CHAR(72) NOT NULL, `Root` SHORT NOT NULL, `Key` CHAR(255) NOT NULL, `Name` CHAR(255), `Value` CHAR(0), `Component_` CHAR(72) NOT NULL PRIMARY KEY `Registry`)",
    "CREATE TABLE `Shortcut` (`Shortcut` CHAR(72) NOT NULL, `Directory_` CHAR(72) NOT NULL, `Name` CHAR(128) NOT NULL, `Component_` CHAR(72) NOT NULL, `Target` CHAR(72) NOT NULL, `Arguments` CHAR(255), `Description` CHAR(255), `Hotkey` SHORT, `Icon_` CHAR(72), `IconIndex` SHORT, `ShowCmd` SHORT, `WkDir` CHAR(72) PRIMARY KEY `Shortcut`)",
    "CREATE TABLE `Upgrade` (`UpgradeCode` CHAR(38) NOT NULL, `VersionMin` CHAR(20), `VersionMax` CHAR(20), `Language` CHAR(255), `Attributes` LONG NOT NULL, `Remove` CHAR(255), `ActionProperty` CHAR(72) NOT NULL PRIMARY KEY `UpgradeCode`, `VersionMin`, `VersionMax`, `Language`)",
];

const EXECUTE_SEQUENCE: &[(&str, i32)] = &[
    ("FindRelatedProducts", 25),
    ("LaunchConditions", 100),
    ("ValidateProductID", 700),
    ("CostInitialize", 800),
    ("FileCost", 900),
    ("CostFinalize", 1000),
    ("MigrateFeatureStates", 1200),
    ("InstallValidate", 1400),
    ("RemoveExistingProducts", 1401),
    ("InstallInitialize", 1500),
    ("ProcessComponents", 1600),
    ("UnpublishFeatures", 1800),
    ("RemoveRegistryValues", 2600),
    ("RemoveShortcuts", 3200),
    ("RemoveFiles", 3500),
    ("InstallFiles", 4000),
    ("CreateShortcuts", 4500),
    ("WriteRegistryValues", 5000),
    ("RegisterUser", 6000),
    ("RegisterProduct", 6100),
    ("PublishFeatures", 6300),
    ("PublishProduct", 6400),
    ("InstallFinalize", 6600),
];

const UI_SEQUENCE: &[(&str, i32)] = &[
    ("FindRelatedProducts", 25),
    ("LaunchConditions", 100),
    ("ValidateProductID", 700),
    ("CostInitialize", 800),
    ("FileCost", 900),
    ("CostFinalize", 1000),
    ("MigrateFeatureStates", 1200),
    ("ExecuteAction", 1300),
];

const ADMIN_EXECUTE_SEQUENCE: &[(&str, i32)] = &[
    ("CostInitialize", 800),
    ("FileCost", 900),
    ("CostFinalize", 1000),
    ("InstallValidate", 1400),
    ("InstallInitialize", 1500),
    ("InstallAdminPackage", 3900),
    ("InstallFiles", 4000),
    ("InstallFinalize", 6600),
];

const ADMIN_UI_SEQUENCE: &[(&str, i32)] = &[
    ("CostInitialize", 800),
    ("FileCost", 900),
    ("CostFinalize", 1000),
    ("ExecuteAction", 1300),
];

const ADVT_EXECUTE_SEQUENCE: &[(&str, i32)] = &[
    ("CostInitialize", 800),
    ("CostFinalize", 1000),
    ("InstallValidate", 1400),
    ("InstallInitialize", 1500),
    ("CreateShortcuts", 4500),
    ("PublishFeatures", 6300),
    ("PublishProduct", 6400),
    ("InstallFinalize", 6600),
];

pub struct PayloadFile {
    pub source: PathBuf,
    /// Install path relative to the install folder, separated by `/`.
    pub install: String,
}

pub struct Package {
    pub name: String,
    pub version: String,
    pub manufacturer: String,
    pub payload: Vec<PayloadFile>,
}

struct FileRow {
    key: String,
    component: String,
    name: String,
    size: u64,
}

struct ComponentRow {
    id: String,
    guid: String,
    directory: String,
    attributes: i32,
    key_path: String,
}

struct RegistryRow {
    id: String,
    key: String,
    name: String,
    value: String,
}

impl Package {
    pub fn write(&self, out: &Path, cab_path: &Path) -> Result<(), String> {
        let mut payload = self.payload.iter().collect::<Vec<_>>();
        payload.sort_by(|left, right| left.install.cmp(&right.install));

        let (directories, directory_ids) = directory_table(&payload);
        let mut used_names: BTreeMap<String, HashSet<String>> = BTreeMap::new();
        let mut files = Vec::with_capacity(payload.len());
        let mut components = Vec::with_capacity(payload.len() + 1);
        let mut own_data: Vec<Vec<u8>> = Vec::with_capacity(payload.len());
        let mut exe_component = String::new();

        for file in payload.iter() {
            let directory = parent_path(&file.install);
            let directory_id = directory_ids
                .get(&directory)
                .ok_or_else(|| format!("no directory for {}", file.install))?
                .clone();
            let data = fs::read(&file.source)
                .map_err(|error| format!("cannot read {}: {error}", file.source.display()))?;
            let name = file_name(&file.install);
            let key = format!("fil{:08X}", hash(&file.install));
            let component = format!("cmp{:08X}", hash(&file.install));
            if file.install == "esp.exe" {
                exe_component = component.clone();
            }

            let used = used_names.entry(directory.clone()).or_default();
            let file_name_column = match fits_83(name) {
                true => {
                    used.insert(name.to_ascii_lowercase());
                    name.to_string()
                }
                false => {
                    let short = short_name(name, used);
                    format!("{short}|{name}")
                }
            };

            files.push(FileRow {
                key: key.clone(),
                component: component.clone(),
                name: file_name_column,
                size: data.len() as u64,
            });
            components.push(ComponentRow {
                id: component,
                guid: guid_for(&format!("file|{}", file.install)),
                directory: directory_id,
                attributes: 256, // 64-bit component
                key_path: key,
            });
            own_data.push(data);
        }
        if exe_component.is_empty() {
            return Err("the payload has no esp.exe".to_string());
        }
        let cab_entries: Vec<CabEntry> = files
            .iter()
            .zip(own_data.iter())
            .map(|(file, data)| CabEntry {
                name: file.key.clone(),
                data,
            })
            .collect();

        let registry = registry_rows();
        components.push(ComponentRow {
            id: REGISTRY_COMPONENT.to_string(),
            guid: guid_for("registry"),
            directory: "INSTALLFOLDER".to_string(),
            attributes: 256 | 4, // 64-bit, registry key path
            key_path: registry
                .first()
                .map(|row| row.id.clone())
                .unwrap_or_default(),
        });

        let cabinet = cab::write(&cab_entries);
        fs::write(cab_path, &cabinet)
            .map_err(|error| format!("cannot write {}: {error}", cab_path.display()))?;

        let product_code = guid_for(&format!("product|{}", self.version));
        let database = Database::create(out)?;
        for schema in SCHEMAS {
            database.ddl(schema)?;
        }

        // Directories
        for (id, parent, name) in &directories {
            database.insert("Directory", &["Directory", "Directory_Parent", "DefaultDir"], |record| {
                set_string(record, 1, id)?;
                set_string(record, 2, parent)?;
                set_string(record, 3, name)
            })?;
        }

        // Components and files
        for component in &components {
            database.insert(
                "Component",
                &["Component", "ComponentId", "Directory_", "Attributes", "Condition", "KeyPath"],
                |record| {
                    set_string(record, 1, &component.id)?;
                    set_string(record, 2, &component.guid)?;
                    set_string(record, 3, &component.directory)?;
                    set_number(record, 4, component.attributes)?;
                    set_string(record, 5, "")?;
                    set_string(record, 6, &component.key_path)
                },
            )?;
        }
        for (sequence, file) in files.iter().enumerate() {
            database.insert(
                "File",
                &[
                    "File", "Component_", "FileName", "FileSize", "Version", "Language",
                    "Attributes", "Sequence",
                ],
                |record| {
                    set_string(record, 1, &file.key)?;
                    set_string(record, 2, &file.component)?;
                    set_string(record, 3, &file.name)?;
                    set_number(record, 4, file.size as i32)?;
                    set_string(record, 5, "")?;
                    set_string(record, 6, "")?;
                    set_number(record, 7, 512)?; // msidbFileAttributesVital
                    set_number(record, 8, (sequence + 1) as i32)
                },
            )?;
            database.insert("FeatureComponents", &["Feature_", "Component_"], |record| {
                set_string(record, 1, FEATURE)?;
                set_string(record, 2, &file.component)
            })?;
        }
        database.insert("FeatureComponents", &["Feature_", "Component_"], |record| {
            set_string(record, 1, FEATURE)?;
            set_string(record, 2, REGISTRY_COMPONENT)
        })?;

        // Feature
        database.insert(
            "Feature",
            &["Feature", "Feature_Parent", "Title", "Description", "Display", "Level", "Directory_", "Attributes"],
            |record| {
                set_string(record, 1, FEATURE)?;
                set_string(record, 2, "")?;
                set_string(record, 3, &self.name)?;
                set_string(record, 4, "")?;
                set_number(record, 5, 2)?;
                set_number(record, 6, 1)?;
                set_string(record, 7, "")?;
                set_number(record, 8, 0)
            },
        )?;

        // Media and the embedded cabinet
        database.insert(
            "Media",
            &["DiskId", "LastSequence", "DiskPrompt", "Cabinet", "VolumeLabel", "Source"],
            |record| {
                set_number(record, 1, 1)?;
                set_number(record, 2, files.len() as i32)?;
                set_string(record, 3, "")?;
                set_string(record, 4, &format!("#{CAB_STREAM}"))?;
                set_string(record, 5, "")?;
                set_string(record, 6, "")
            },
        )?;
        database.insert("_Streams", &["Name", "Data"], |record| {
            set_string(record, 1, CAB_STREAM)?;
            set_stream(record, 2, cab_path)
        })?;

        // Shortcut and icon
        database.insert(
            "Shortcut",
            &[
                "Shortcut", "Directory_", "Name", "Component_", "Target", "Arguments",
                "Description", "Hotkey", "Icon_", "IconIndex", "ShowCmd", "WkDir",
            ],
            |record| {
                set_string(record, 1, "StartMenu")?;
                set_string(record, 2, "ProgramMenuFolder")?;
                set_string(record, 3, &self.name)?;
                set_string(record, 4, &exe_component)?;
                set_string(record, 5, "[INSTALLFOLDER]esp.exe")?;
                set_string(record, 6, "")?;
                set_string(record, 7, "Read and edit Markdown, CSV, todo.txt and Graphviz DOT")?;
                set_number(record, 8, 0)?;
                set_string(record, 9, "")?;
                set_number(record, 10, 0)?;
                set_number(record, 11, 1)?;
                set_string(record, 12, "INSTALLFOLDER")
            },
        )?;

        // "Open with" registration in the user's own hive
        for row in &registry {
            database.insert(
                "Registry",
                &["Registry", "Root", "Key", "Name", "Value", "Component_"],
                |record| {
                    set_string(record, 1, &row.id)?;
                    set_number(record, 2, 1)?; // HKEY_CURRENT_USER
                    set_string(record, 3, &row.key)?;
                    set_string(record, 4, &row.name)?;
                    set_string(record, 5, &row.value)?;
                    set_string(record, 6, REGISTRY_COMPONENT)
                },
            )?;
        }

        // Properties
        let properties: [(&str, String); 6] = [
            ("ProductCode", product_code.clone()),
            ("ProductName", self.name.clone()),
            ("ProductVersion", self.version.clone()),
            ("ProductLanguage", "1033".to_string()),
            ("Manufacturer", self.manufacturer.clone()),
            ("UpgradeCode", UPGRADE_CODE.to_string()),
        ];
        for (property, value) in &properties {
            database.insert("Property", &["Property", "Value"], |record| {
                set_string(record, 1, property)?;
                set_string(record, 2, value)
            })?;
        }
        database.insert("Property", &["Property", "Value"], |record| {
            set_string(record, 1, "SecureCustomProperties")?;

            set_string(record, 2, &format!("{UPGRADE_PROPERTY};{DOWNGRADE_PROPERTY};REMOVE;REINSTALL;REINSTALLMODE;ESP_INSTALLDIR"))
        })?;
        for (property, value) in [
            ("ESP_INSTALLDIR", "INSTALLFOLDER"),
            ("DefaultUIFont", "ESP_Font"),
            ("ErrorDialog", "ErrorDlg"),
        ] {
            database.insert("Property", &["Property", "Value"], |record| {
                set_string(record, 1, property)?;
                set_string(record, 2, value)
            })?;
        }
        crate::ui::add(&database)?;

        // Upgrades: detect any older package, and refuse a newer one.
        database.insert(
            "Upgrade",
            &["UpgradeCode", "VersionMin", "VersionMax", "Language", "Attributes", "Remove", "ActionProperty"],
            |record| {
                set_string(record, 1, UPGRADE_CODE)?;
                set_string(record, 2, "")?;
                set_string(record, 3, &self.version)?;
                set_string(record, 4, "")?;
                set_number(record, 5, 1)?; // minimum inclusive
                set_string(record, 6, "")?;
                set_string(record, 7, UPGRADE_PROPERTY)
            },
        )?;
        database.insert(
            "Upgrade",
            &["UpgradeCode", "VersionMin", "VersionMax", "Language", "Attributes", "Remove", "ActionProperty"],
            |record| {
                set_string(record, 1, UPGRADE_CODE)?;
                set_string(record, 2, &self.version)?;
                set_string(record, 3, "")?;
                set_string(record, 4, "")?;
                set_number(record, 5, 2)?; // maximum inclusive
                set_string(record, 6, "")?;
                set_string(record, 7, DOWNGRADE_PROPERTY)
            },
        )?;
        database.insert("LaunchCondition", &["Condition", "Description"], |record| {
            set_string(record, 1, &format!("NOT {DOWNGRADE_PROPERTY}"))?;
            set_string(record, 2, "A newer version of ESP is already installed.")
        })?;

        // Sequences
        for (table, actions) in [
            ("InstallExecuteSequence", EXECUTE_SEQUENCE),
            ("InstallUISequence", UI_SEQUENCE),
            ("AdminExecuteSequence", ADMIN_EXECUTE_SEQUENCE),
            ("AdminUISequence", ADMIN_UI_SEQUENCE),
            ("AdvtExecuteSequence", ADVT_EXECUTE_SEQUENCE),
        ] {
            for (action, sequence) in actions {
                database.insert(table, &["Action", "Condition", "Sequence"], |record| {
                    set_string(record, 1, action)?;
                    set_string(record, 2, "")?;
                    set_number(record, 3, *sequence)
                })?;
            }
        }

        database.summary(&self.name, &self.manufacturer, &product_code)?;
        database.commit()?;
        drop(database);

        // Read the finished package back and check the payload is in there.
        let written = Database::open(out)?;
        let rows = written.count("File")?;
        let media = written.count("Media")?;
        drop(written);
        if rows != files.len() {
            return Err(format!(
                "the package lists {rows} files instead of {}",
                files.len()
            ));
        }
        if media != 1 {
            return Err(format!("the package has {media} media rows"));
        }
        Ok(())
    }
}

fn directory_table(payload: &[&PayloadFile]) -> (Vec<(String, String, String)>, BTreeMap<String, String>) {
    let mut directories = vec![
        ("TARGETDIR".to_string(), String::new(), "SourceDir".to_string()),
        ("LocalAppDataFolder".to_string(), "TARGETDIR".to_string(), ".".to_string()),
        ("ProgramsFolder".to_string(), "LocalAppDataFolder".to_string(), "Programs".to_string()),
        ("INSTALLFOLDER".to_string(), "ProgramsFolder".to_string(), "ESP".to_string()),
        ("ProgramMenuFolder".to_string(), "TARGETDIR".to_string(), ".".to_string()),
    ];
    let mut ids = BTreeMap::new();
    ids.insert(String::new(), "INSTALLFOLDER".to_string());

    let mut wanted: Vec<String> = Vec::new();
    for file in payload {
        let mut path = String::new();
        for part in parent_path(&file.install).split('/').filter(|part| !part.is_empty()) {
            if !path.is_empty() {
                path.push('/');
            }
            path.push_str(part);
            if !wanted.contains(&path) {
                wanted.push(path.clone());
            }
        }
    }
    wanted.sort();
    for path in wanted {
        let id = format!("dir{:08X}", hash(&path));
        let parent = parent_path(&path);
        let parent_id = ids[&parent].clone();
        let name = path.rsplit('/').next().unwrap_or(&path).to_string();
        directories.push((id.clone(), parent_id, name));
        ids.insert(path, id);
    }
    (directories, ids)
}

fn parent_path(path: &str) -> String {
    match path.rsplit_once('/') {
        Some((parent, _)) => parent.to_string(),
        None => String::new(),
    }
}

fn file_name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// True when the name is already a valid 8.3 name and needs no short form.
fn fits_83(name: &str) -> bool {
    let (base, extension) = match name.rsplit_once('.') {
        Some((base, extension)) if !base.is_empty() => (base, extension),
        _ => (name, ""),
    };
    let valid = |text: &str| {
        text.chars()
            .all(|character| character.is_ascii_alphanumeric() || "-_~!#$%&'()@^`{}".contains(character))
    };
    base.len() <= 8
        && extension.len() <= 3
        && !base.is_empty()
        && !base.contains('.')
        && valid(base)
        && valid(extension)
}

/// A generated short name that is unique inside its directory.
fn short_name(name: &str, used: &mut HashSet<String>) -> String {
    let (stem, extension) = match name.rsplit_once('.') {
        Some((stem, extension)) if !stem.is_empty() => (stem, extension),
        _ => (name, ""),
    };
    let extension: String = extension
        .chars()
        .filter(|character| character.is_ascii_alphanumeric())
        .take(3)
        .collect::<String>()
        .to_ascii_uppercase();
    let stem: String = stem
        .chars()
        .filter(|character| character.is_ascii_alphanumeric())
        .map(|character| character.to_ascii_uppercase())
        .collect();

    for counter in 1..1000 {
        let suffix = format!("~{counter}");
        let keep = 8usize.saturating_sub(suffix.len()).max(1);
        let mut base: String = stem.chars().take(keep).collect();
        if base.is_empty() {
            base.push('F');
        }
        base.push_str(&suffix);
        let candidate = match extension.is_empty() {
            true => base,
            false => format!("{base}.{extension}"),
        };
        if used.insert(candidate.to_ascii_lowercase()) {
            return candidate;
        }
    }
    format!("F{:07X}.{:03X}", hash(name) & 0x0FFF_FFFF, hash(name) & 0xFFF)
}

fn registry_rows() -> Vec<RegistryRow> {
    let mut rows = Vec::new();
    let mut push = |key: String, name: &str, value: &str| {
        let id = format!("reg{:08X}", hash(&format!("{key}|{name}")));
        rows.push(RegistryRow {
            id,
            key,
            name: name.to_string(),
            value: value.to_string(),
        });
    };

    let command = "\"[INSTALLFOLDER]esp.exe\" \"%1\"";
    let icon = "[INSTALLFOLDER]esp.exe,0";
    for association in &ASSOCIATIONS {
        let base = format!("Software\\Classes\\{}", association.prog_id);
        push(base.clone(), "", association.description);
        push(format!("{base}\\DefaultIcon"), "", icon);
        push(format!("{base}\\shell\\open\\command"), "", command);
        for extension in association.extensions {
            push(
                format!("Software\\Classes\\{extension}\\OpenWithProgids"),
                association.prog_id,
                "",
            );
        }
    }

    let app = "Software\\Classes\\Applications\\esp.exe".to_string();
    push(app.clone(), "FriendlyAppName", "ESP");
    push(format!("{app}\\shell\\open\\command"), "", command);
    for extension in OPEN_WITH_TYPES {
        push(format!("{app}\\SupportedTypes"), extension, "");
    }
    rows
}

fn hash(text: &str) -> u32 {
    let mut value: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in text.as_bytes() {
        value ^= *byte as u64;
        value = value.wrapping_mul(0x0000_0100_0000_01b3);
    }
    (value ^ (value >> 32)) as u32
}

/// A stable GUID for a name, so upgrades keep the same component identity.
fn guid_for(name: &str) -> String {
    fn fnv1a(seed: u64, bytes: &[u8]) -> u64 {
        let mut value = seed;
        for byte in bytes {
            value ^= *byte as u64;
            value = value.wrapping_mul(0x0000_0100_0000_01b3);
        }
        value
    }
    let high = fnv1a(0xcbf2_9ce4_8422_2325, name.as_bytes());
    let low = fnv1a(0x8422_2325_cbf2_9ce4, name.as_bytes());
    // Shape the value like a name-based (version 5) GUID.
    let high = (high & !0xF000) | 0x5000;
    let low = (low & !(0xC000u64 << 48)) | (0x8000u64 << 48);
    format!(
        "{{{:08X}-{:04X}-{:04X}-{:04X}-{:012X}}}",
        (high >> 32) as u32,
        (high >> 16) as u16,
        high as u16,
        (low >> 48) as u16,
        low & 0xFFFF_FFFF_FFFF
    )
}

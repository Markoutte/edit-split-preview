//! Authoring an MSI database through the Windows Installer API.
//!
//! msi.dll can create a database and run the same SQL the installer uses at
//! run time, which keeps the file format (structured storage, string pool,
//! table schemas) out of this repository: we describe tables and rows, and
//! Windows writes the package.

use std::path::Path;
use std::ptr;

use windows::core::{HSTRING, PCWSTR};
use windows::Win32::System::ApplicationInstallationAndServicing::{
    MsiCloseHandle, MsiCreateRecord, MsiDatabaseCommit, MsiDatabaseOpenViewW,
    MsiGetSummaryInformationW, MsiOpenDatabaseW, MsiRecordSetInteger, MsiRecordSetStreamW,
    MsiRecordSetStringW, MsiSummaryInfoPersist, MsiSummaryInfoSetPropertyW, MsiViewClose,
    MsiViewExecute, MsiViewFetch, MsiViewModify, MSIDBOPEN_CREATE, MSIDBOPEN_READONLY, MSIHANDLE,
    MSIMODIFY_INSERT,
};

/// Summary Information property ids (the MSI package summary).
const PID_CODEPAGE: u32 = 1;
const PID_TITLE: u32 = 2;
const PID_SUBJECT: u32 = 3;
const PID_AUTHOR: u32 = 4;
const PID_KEYWORDS: u32 = 5;
const PID_COMMENTS: u32 = 6;
const PID_TEMPLATE: u32 = 7;
const PID_REVISION: u32 = 9;
const PID_PAGECOUNT: u32 = 14;
const PID_WORDCOUNT: u32 = 15;
const PID_SECURITY: u32 = 19;

const VT_I2: u32 = 2;
const VT_I4: u32 = 3;
const VT_LPSTR: u32 = 30;

pub struct Database {
    handle: MSIHANDLE,
}

impl Drop for Database {
    fn drop(&mut self) {
        unsafe {
            MsiCloseHandle(self.handle);
        }
    }
}

fn check(code: u32, what: &str) -> Result<(), String> {
    if code == 0 {
        Ok(())
    } else {
        Err(format!("{what} failed (MSI error {code})"))
    }
}

impl Database {
    /// Create a package. Schema changes need transact mode, so every change is
    /// committed once at the end.
    pub fn create(path: &Path) -> Result<Database, String> {
        let mut handle = MSIHANDLE::default();
        check(
            unsafe { MsiOpenDatabaseW(&HSTRING::from(path), MSIDBOPEN_CREATE, &mut handle) },
            "opening the new database",
        )?;
        Ok(Database { handle })
    }

    pub fn open(path: &Path) -> Result<Database, String> {
        let mut handle = MSIHANDLE::default();
        check(
            unsafe { MsiOpenDatabaseW(&HSTRING::from(path), MSIDBOPEN_READONLY, &mut handle) },
            "reopening the database",
        )?;
        Ok(Database { handle })
    }

    /// Run a statement that takes no parameters, such as `CREATE TABLE`.
    pub fn ddl(&self, sql: &str) -> Result<(), String> {
        let mut view = MSIHANDLE::default();
        check(
            unsafe { MsiDatabaseOpenViewW(self.handle, &HSTRING::from(sql), &mut view) },
            "opening a view",
        )?;
        let result = check(unsafe { MsiViewExecute(view, MSIHANDLE::default()) }, sql);
        unsafe {
            MsiViewClose(view);
            MsiCloseHandle(view);
        }
        result
    }

    /// Insert one row. `fill` sets the fields of a fresh record (fields are
    /// numbered from 1). A row is inserted by modifying a view over exactly
    /// those columns, which is also the only way to embed a stream.
    pub fn insert(
        &self,
        table: &str,
        columns: &[&str],
        fill: impl FnOnce(MSIHANDLE) -> Result<(), String>,
    ) -> Result<(), String> {
        let names = columns
            .iter()
            .map(|column| format!("`{column}`"))
            .collect::<Vec<_>>()
            .join(", ");
        let sql = format!("SELECT {names} FROM `{table}`");

        let mut view = MSIHANDLE::default();
        check(
            unsafe { MsiDatabaseOpenViewW(self.handle, &HSTRING::from(sql), &mut view) },
            "opening a row view",
        )?;
        let record = unsafe { MsiCreateRecord(columns.len() as u32) };
        let result = match fill(record) {
            Ok(()) => check(
                unsafe { MsiViewModify(view, MSIMODIFY_INSERT, record) },
                &format!("inserting into {table}"),
            ),
            Err(error) => Err(error),
        };
        unsafe {
            MsiCloseHandle(record);
            MsiViewClose(view);
            MsiCloseHandle(view);
        }
        result
    }

    /// Number of rows in a table, read back through a `SELECT`.
    pub fn count(&self, table: &str) -> Result<usize, String> {
        let mut view = MSIHANDLE::default();
        check(
            unsafe {
                MsiDatabaseOpenViewW(
                    self.handle,
                    &HSTRING::from(format!("SELECT * FROM `{table}`")),
                    &mut view,
                )
            },
            "opening a select view",
        )?;
        let mut executed = check(unsafe { MsiViewExecute(view, MSIHANDLE::default()) }, "counting rows");
        let mut rows = 0;
        while executed.is_ok() {
            let mut record = MSIHANDLE::default();
            match unsafe { MsiViewFetch(view, &mut record) } {
                0 => {
                    rows += 1;
                    unsafe {
                        MsiCloseHandle(record);
                    }
                }
                0x0000_0103 => break, // ERROR_NO_MORE_ITEMS
                code => executed = Err(format!("reading {table} failed (MSI error {code})")),
            }
        }
        unsafe {
            MsiViewClose(view);
            MsiCloseHandle(view);
        }
        executed?;
        Ok(rows)
    }

    pub fn commit(&self) -> Result<(), String> {
        check(unsafe { MsiDatabaseCommit(self.handle) }, "committing the database")
    }

    /// Write the package summary. `word_count` carries the bit flags Windows
    /// Installer reads, including "no elevated privileges required".
    pub fn summary(&self, product: &str, manufacturer: &str, revision: &str) -> Result<(), String> {
        let mut summary = MSIHANDLE::default();
        check(
            unsafe { MsiGetSummaryInformationW(self.handle, PCWSTR::null(), 16, &mut summary) },
            "opening the summary information",
        )?;

        let string = |id: u32, value: &str| -> Result<(), String> {
            check(
                unsafe {
                    MsiSummaryInfoSetPropertyW(
                        summary,
                        id,
                        VT_LPSTR,
                        0,
                        ptr::null_mut(),
                        &HSTRING::from(value),
                    )
                },
                "writing a summary string",
            )
        };
        let number = |id: u32, kind: u32, value: i32| -> Result<(), String> {
            check(
                unsafe {
                    MsiSummaryInfoSetPropertyW(
                        summary,
                        id,
                        kind,
                        value,
                        ptr::null_mut(),
                        PCWSTR::null(),
                    )
                },
                "writing a summary number",
            )
        };

        let result = (|| {
            string(PID_TITLE, "Installation Database")?;
            string(PID_SUBJECT, product)?;
            string(PID_AUTHOR, manufacturer)?;
            string(PID_KEYWORDS, "Installer")?;
            string(PID_COMMENTS, "This installer database contains the logic and data required to install ESP.")?;
            string(PID_TEMPLATE, "x64;1033")?;
            string(PID_REVISION, revision)?;
            number(PID_CODEPAGE, VT_I2, 1252)?;
            number(PID_PAGECOUNT, VT_I4, 500)?;
            // 0x02 = compressed payload, 0x08 = no elevated privileges needed.
            number(PID_WORDCOUNT, VT_I4, 0x02 | 0x08)?;
            number(PID_SECURITY, VT_I2, 2)?;
            check(unsafe { MsiSummaryInfoPersist(summary) }, "saving the summary information")
        })();

        unsafe {
            MsiCloseHandle(summary);
        }
        result
    }
}

pub fn set_string(record: MSIHANDLE, field: u32, value: &str) -> Result<(), String> {
    check(
        unsafe { MsiRecordSetStringW(record, field, &HSTRING::from(value)) },
        "setting a string field",
    )
}

pub fn set_number(record: MSIHANDLE, field: u32, value: i32) -> Result<(), String> {
    check(
        unsafe { MsiRecordSetInteger(record, field, value) },
        "setting a number field",
    )
}

pub fn set_stream(record: MSIHANDLE, field: u32, path: &Path) -> Result<(), String> {
    check(
        unsafe { MsiRecordSetStreamW(record, field, &HSTRING::from(path)) },
        "embedding a stream",
    )
}

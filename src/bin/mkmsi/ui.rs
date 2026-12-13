//! The installer UI: a small wizard of our own dialogs.
//!
//! Windows Installer does not draw a user interface by itself; a package has
//! to carry its dialogs. These few screens are enough for ESP: choose a folder
//! and install, or, when ESP is already installed, repair or remove it.
//!
//! Layout numbers are dialog units; `Attributes` bits are the MSI control
//! flags (1 visible, 2 enabled, 0x10000 transparent, 0x20000 no prefix).

use crate::msi::{set_number, set_string, Database};

const TEXT: i32 = 1;
const PATH_EDIT: i32 = 11;
const PROGRESS_BAR: i32 = 12;
const PUSH_BUTTON: i32 = 8;
const DIRECTORY_LIST: i32 = 15;
const DIRECTORY_COMBO: i32 = 16;

/// Visible, enabled, transparent text that accepts a `{\Style}` prefix.
const TEXT_ATTRIBUTES: i32 = 0x30003;
/// Visible, enabled button.
const BUTTON_ATTRIBUTES: i32 = 3;
/// Visible, enabled path edit.
const PATH_ATTRIBUTES: i32 = 11;
/// Visible, transparent progress bar.
const PROGRESS_ATTRIBUTES: i32 = 0x10001;
/// Visible, enabled directory list.
const LIST_ATTRIBUTES: i32 = 15;
/// Visible, enabled, sorted directory combo.
const COMBO_ATTRIBUTES: i32 = 393227;

/// Modeless dialog that can be minimised, for the progress screen.
const MODELESS: i32 = 5;
/// Modal dialog with a title bar and a minimise box.
const MODAL: i32 = 7;

struct DialogRow {
    id: &'static str,
    width: i32,
    height: i32,
    attributes: i32,
    title: &'static str,
    first: &'static str,
    default: &'static str,
    cancel: &'static str,
}

struct ControlRow {
    dialog: &'static str,
    control: &'static str,
    kind: i32,
    x: i32,
    y: i32,
    width: i32,
    height: i32,
    attributes: i32,
    property: &'static str,
    text: &'static str,
    next: &'static str,
}

struct EventRow {
    dialog: &'static str,
    control: &'static str,
    event: &'static str,
    argument: &'static str,
    condition: &'static str,
    ordering: i32,
}

const DIALOGS: &[DialogRow] = &[
    DialogRow {
        id: "InstallDlg",
        width: 320,
        height: 190,
        attributes: MODAL,
        title: "[ProductName] Setup",
        first: "Install",
        default: "Install",
        cancel: "Cancel",
    },
    DialogRow {
        id: "BrowseDlg",
        width: 320,
        height: 230,
        attributes: MODAL,
        title: "[ProductName] Setup",
        first: "Folder",
        default: "OK",
        cancel: "Cancel",
    },
    DialogRow {
        id: "MaintenanceDlg",
        width: 320,
        height: 190,
        attributes: MODAL,
        title: "[ProductName] Setup",
        first: "Repair",
        default: "Repair",
        cancel: "Cancel",
    },
    DialogRow {
        id: "RemoveDlg",
        width: 320,
        height: 170,
        attributes: MODAL,
        title: "[ProductName] Setup",
        first: "Back",
        default: "Back",
        cancel: "Cancel",
    },
    DialogRow {
        id: "ProgressDlg",
        width: 320,
        height: 170,
        attributes: MODELESS,
        title: "[ProductName] Setup",
        first: "Cancel",
        default: "Cancel",
        cancel: "Cancel",
    },
    DialogRow {
        id: "ExitDialog",
        width: 320,
        height: 180,
        attributes: MODAL,
        title: "[ProductName] Setup",
        first: "Finish",
        default: "Finish",
        cancel: "Finish",
    },
    DialogRow {
        id: "CancelDlg",
        width: 260,
        height: 90,
        attributes: MODAL,
        title: "[ProductName] Setup",
        first: "No",
        default: "No",
        cancel: "No",
    },
    DialogRow {
        id: "UserExit",
        width: 320,
        height: 170,
        attributes: MODAL,
        title: "[ProductName] Setup",
        first: "Finish",
        default: "Finish",
        cancel: "Finish",
    },
    DialogRow {
        id: "FatalError",
        width: 320,
        height: 170,
        attributes: MODAL,
        title: "[ProductName] Setup",
        first: "Finish",
        default: "Finish",
        cancel: "Finish",
    },
    DialogRow {
        id: "ErrorDlg",
        width: 270,
        height: 105,
        attributes: MODAL,
        title: "[ProductName] Setup",
        first: "ErrorText",
        default: "ErrorText",
        cancel: "",
    },
];

const CONTROLS: &[ControlRow] = &[
    // --- Install -----------------------------------------------------------
    ControlRow {
        dialog: "InstallDlg",
        control: "Title",
        kind: TEXT,
        x: 15,
        y: 10,
        width: 290,
        height: 18,
        attributes: TEXT_ATTRIBUTES,
        property: "",
        text: "Install [ProductName] [ProductVersion]",
        next: "",
    },
    ControlRow {
        dialog: "InstallDlg",
        control: "Info",
        kind: TEXT,
        x: 15,
        y: 34,
        width: 290,
        height: 28,
        attributes: TEXT_ATTRIBUTES,
        property: "",
        text: "Choose the folder ESP should be installed in, then click Install. Administrator rights are not required.",
        next: "",
    },
    ControlRow {
        dialog: "InstallDlg",
        control: "PathLabel",
        kind: TEXT,
        x: 15,
        y: 74,
        width: 290,
        height: 10,
        attributes: TEXT_ATTRIBUTES,
        property: "",
        text: "Install folder:",
        next: "",
    },
    ControlRow {
        dialog: "InstallDlg",
        control: "Folder",
        kind: PATH_EDIT,
        x: 15,
        y: 86,
        width: 228,
        height: 15,
        attributes: PATH_ATTRIBUTES,
        property: "ESP_INSTALLDIR",
        text: "",
        next: "Change",
    },
    ControlRow {
        dialog: "InstallDlg",
        control: "Change",
        kind: PUSH_BUTTON,
        x: 250,
        y: 85,
        width: 55,
        height: 17,
        attributes: BUTTON_ATTRIBUTES,
        property: "",
        text: "&Change...",
        next: "Install",
    },
    ControlRow {
        dialog: "InstallDlg",
        control: "Install",
        kind: PUSH_BUTTON,
        x: 175,
        y: 160,
        width: 65,
        height: 17,
        attributes: BUTTON_ATTRIBUTES,
        property: "",
        text: "&Install",
        next: "Cancel",
    },
    ControlRow {
        dialog: "InstallDlg",
        control: "Cancel",
        kind: PUSH_BUTTON,
        x: 250,
        y: 160,
        width: 55,
        height: 17,
        attributes: BUTTON_ATTRIBUTES,
        property: "",
        text: "Cancel",
        next: "Folder",
    },
    // --- Browse ------------------------------------------------------------
    ControlRow {
        dialog: "BrowseDlg",
        control: "Title",
        kind: TEXT,
        x: 15,
        y: 10,
        width: 290,
        height: 18,
        attributes: TEXT_ATTRIBUTES,
        property: "",
        text: "Change the install folder",
        next: "",
    },
    ControlRow {
        dialog: "BrowseDlg",
        control: "LookInLabel",
        kind: TEXT,
        x: 15,
        y: 40,
        width: 70,
        height: 10,
        attributes: TEXT_ATTRIBUTES,
        property: "",
        text: "&Look in:",
        next: "Combo",
    },
    ControlRow {
        dialog: "BrowseDlg",
        control: "Combo",
        kind: DIRECTORY_COMBO,
        x: 70,
        y: 36,
        width: 215,
        height: 120,
        attributes: COMBO_ATTRIBUTES,
        property: "_BrowseProperty",
        text: "",
        next: "List",
    },
    ControlRow {
        dialog: "BrowseDlg",
        control: "Up",
        kind: PUSH_BUTTON,
        x: 292,
        y: 50,
        width: 18,
        height: 16,
        attributes: BUTTON_ATTRIBUTES,
        property: "",
        text: "Up",
        next: "OK",
    },
    ControlRow {
        dialog: "BrowseDlg",
        control: "List",
        kind: DIRECTORY_LIST,
        x: 15,
        y: 58,
        width: 275,
        height: 100,
        attributes: LIST_ATTRIBUTES,
        property: "_BrowseProperty",
        text: "",
        next: "FolderLabel",
    },
    ControlRow {
        dialog: "BrowseDlg",
        control: "FolderLabel",
        kind: TEXT,
        x: 15,
        y: 168,
        width: 290,
        height: 10,
        attributes: TEXT_ATTRIBUTES,
        property: "",
        text: "&Folder name:",
        next: "Folder",
    },
    ControlRow {
        dialog: "BrowseDlg",
        control: "Folder",
        kind: PATH_EDIT,
        x: 15,
        y: 180,
        width: 290,
        height: 15,
        attributes: PATH_ATTRIBUTES,
        property: "_BrowseProperty",
        text: "",
        next: "OK",
    },
    ControlRow {
        dialog: "BrowseDlg",
        control: "OK",
        kind: PUSH_BUTTON,
        x: 175,
        y: 203,
        width: 65,
        height: 17,
        attributes: BUTTON_ATTRIBUTES,
        property: "",
        text: "OK",
        next: "Cancel",
    },
    ControlRow {
        dialog: "BrowseDlg",
        control: "Cancel",
        kind: PUSH_BUTTON,
        x: 250,
        y: 203,
        width: 55,
        height: 17,
        attributes: BUTTON_ATTRIBUTES,
        property: "",
        text: "Cancel",
        next: "Folder",
    },
    // --- Maintenance -------------------------------------------------------
    ControlRow {
        dialog: "MaintenanceDlg",
        control: "Title",
        kind: TEXT,
        x: 15,
        y: 10,
        width: 290,
        height: 18,
        attributes: TEXT_ATTRIBUTES,
        property: "",
        text: "[ProductName] is already installed",
        next: "",
    },
    ControlRow {
        dialog: "MaintenanceDlg",
        control: "Info",
        kind: TEXT,
        x: 15,
        y: 36,
        width: 290,
        height: 44,
        attributes: TEXT_ATTRIBUTES,
        property: "",
        text: "ESP [ProductVersion] is installed for this user. Repair the installation if something is missing or broken, or remove ESP from this computer.",
        next: "",
    },
    ControlRow {
        dialog: "MaintenanceDlg",
        control: "Repair",
        kind: PUSH_BUTTON,
        x: 15,
        y: 100,
        width: 90,
        height: 18,
        attributes: BUTTON_ATTRIBUTES,
        property: "",
        text: "&Repair",
        next: "Remove",
    },
    ControlRow {
        dialog: "MaintenanceDlg",
        control: "Remove",
        kind: PUSH_BUTTON,
        x: 115,
        y: 100,
        width: 90,
        height: 18,
        attributes: BUTTON_ATTRIBUTES,
        property: "",
        text: "Re&move",
        next: "Cancel",
    },
    ControlRow {
        dialog: "MaintenanceDlg",
        control: "Cancel",
        kind: PUSH_BUTTON,
        x: 250,
        y: 160,
        width: 55,
        height: 17,
        attributes: BUTTON_ATTRIBUTES,
        property: "",
        text: "Cancel",
        next: "Repair",
    },
    // --- Remove confirmation ----------------------------------------------
    ControlRow {
        dialog: "RemoveDlg",
        control: "Title",
        kind: TEXT,
        x: 15,
        y: 10,
        width: 290,
        height: 18,
        attributes: TEXT_ATTRIBUTES,
        property: "",
        text: "Remove [ProductName]",
        next: "",
    },
    ControlRow {
        dialog: "RemoveDlg",
        control: "Info",
        kind: TEXT,
        x: 15,
        y: 36,
        width: 290,
        height: 50,
        attributes: TEXT_ATTRIBUTES,
        property: "",
        text: "ESP will be removed from this computer. Your documents and your ESP settings in %LOCALAPPDATA%\\ESP are kept.",
        next: "",
    },
    ControlRow {
        dialog: "RemoveDlg",
        control: "RemoveNow",
        kind: PUSH_BUTTON,
        x: 175,
        y: 135,
        width: 65,
        height: 17,
        attributes: BUTTON_ATTRIBUTES,
        property: "",
        text: "&Remove",
        next: "Back",
    },
    ControlRow {
        dialog: "RemoveDlg",
        control: "Back",
        kind: PUSH_BUTTON,
        x: 110,
        y: 135,
        width: 55,
        height: 17,
        attributes: BUTTON_ATTRIBUTES,
        property: "",
        text: "&Back",
        next: "Cancel",
    },
    ControlRow {
        dialog: "RemoveDlg",
        control: "Cancel",
        kind: PUSH_BUTTON,
        x: 250,
        y: 135,
        width: 55,
        height: 17,
        attributes: BUTTON_ATTRIBUTES,
        property: "",
        text: "Cancel",
        next: "RemoveNow",
    },
    // --- Progress ----------------------------------------------------------
    ControlRow {
        dialog: "ProgressDlg",
        control: "Title",
        kind: TEXT,
        x: 15,
        y: 12,
        width: 290,
        height: 18,
        attributes: TEXT_ATTRIBUTES,
        property: "",
        text: "Please wait",
        next: "",
    },
    ControlRow {
        dialog: "ProgressDlg",
        control: "Info",
        kind: TEXT,
        x: 15,
        y: 38,
        width: 290,
        height: 30,
        attributes: TEXT_ATTRIBUTES,
        property: "",
        text: "The Setup Wizard is configuring ESP. This can take a moment.",
        next: "",
    },
    ControlRow {
        dialog: "ProgressDlg",
        control: "StatusLabel",
        kind: TEXT,
        x: 15,
        y: 104,
        width: 45,
        height: 10,
        attributes: TEXT_ATTRIBUTES,
        property: "",
        text: "Status:",
        next: "",
    },
    ControlRow {
        dialog: "ProgressDlg",
        control: "ActionText",
        kind: TEXT,
        x: 65,
        y: 104,
        width: 240,
        height: 10,
        attributes: TEXT_ATTRIBUTES,
        property: "",
        text: "",
        next: "",
    },
    ControlRow {
        dialog: "ProgressDlg",
        control: "ProgressBar",
        kind: PROGRESS_BAR,
        x: 15,
        y: 120,
        width: 290,
        height: 10,
        attributes: PROGRESS_ATTRIBUTES,
        property: "",
        text: "Progress done",
        next: "Cancel",
    },
    ControlRow {
        dialog: "ProgressDlg",
        control: "Cancel",
        kind: PUSH_BUTTON,
        x: 250,
        y: 145,
        width: 55,
        height: 17,
        attributes: BUTTON_ATTRIBUTES,
        property: "",
        text: "Cancel",
        next: "ProgressBar",
    },
    // --- Finish ------------------------------------------------------------
    ControlRow {
        dialog: "ExitDialog",
        control: "Title",
        kind: TEXT,
        x: 15,
        y: 10,
        width: 290,
        height: 18,
        attributes: TEXT_ATTRIBUTES,
        property: "",
        text: "Completed the [ProductName] Setup Wizard",
        next: "",
    },
    ControlRow {
        dialog: "ExitDialog",
        control: "Info",
        kind: TEXT,
        x: 15,
        y: 38,
        width: 290,
        height: 40,
        attributes: TEXT_ATTRIBUTES,
        property: "",
        text: "Click Finish to exit the Setup Wizard.",
        next: "",
    },
    ControlRow {
        dialog: "ExitDialog",
        control: "Finish",
        kind: PUSH_BUTTON,
        x: 250,
        y: 150,
        width: 55,
        height: 17,
        attributes: BUTTON_ATTRIBUTES,
        property: "",
        text: "&Finish",
        next: "Back",
    },
    ControlRow {
        dialog: "ExitDialog",
        control: "Back",
        kind: PUSH_BUTTON,
        x: 180,
        y: 150,
        width: 55,
        height: 17,
        attributes: 1,
        property: "",
        text: "&Back",
        next: "Finish",
    },
    // --- Cancel confirmation ----------------------------------------------
    ControlRow {
        dialog: "CancelDlg",
        control: "Info",
        kind: TEXT,
        x: 15,
        y: 15,
        width: 230,
        height: 30,
        attributes: TEXT_ATTRIBUTES,
        property: "",
        text: "Are you sure you want to cancel [ProductName] Setup?",
        next: "No",
    },
    ControlRow {
        dialog: "CancelDlg",
        control: "Yes",
        kind: PUSH_BUTTON,
        x: 75,
        y: 60,
        width: 55,
        height: 17,
        attributes: BUTTON_ATTRIBUTES,
        property: "",
        text: "&Yes",
        next: "No",
    },
    ControlRow {
        dialog: "CancelDlg",
        control: "No",
        kind: PUSH_BUTTON,
        x: 140,
        y: 60,
        width: 55,
        height: 17,
        attributes: BUTTON_ATTRIBUTES,
        property: "",
        text: "&No",
        next: "Yes",
    },
    // --- Interrupted and failed -------------------------------------------
    ControlRow {
        dialog: "UserExit",
        control: "Title",
        kind: TEXT,
        x: 15,
        y: 10,
        width: 290,
        height: 18,
        attributes: TEXT_ATTRIBUTES,
        property: "",
        text: "[ProductName] Setup was interrupted",
        next: "",
    },
    ControlRow {
        dialog: "UserExit",
        control: "Info",
        kind: TEXT,
        x: 15,
        y: 38,
        width: 290,
        height: 44,
        attributes: TEXT_ATTRIBUTES,
        property: "",
        text: "The installation was cancelled and your system has not been modified. Click Finish to exit the Setup Wizard.",
        next: "",
    },
    ControlRow {
        dialog: "UserExit",
        control: "Finish",
        kind: PUSH_BUTTON,
        x: 250,
        y: 140,
        width: 55,
        height: 17,
        attributes: BUTTON_ATTRIBUTES,
        property: "",
        text: "&Finish",
        next: "Back",
    },
    ControlRow {
        dialog: "UserExit",
        control: "Back",
        kind: PUSH_BUTTON,
        x: 180,
        y: 140,
        width: 55,
        height: 17,
        attributes: 1,
        property: "",
        text: "&Back",
        next: "Finish",
    },
    ControlRow {
        dialog: "FatalError",
        control: "Title",
        kind: TEXT,
        x: 15,
        y: 10,
        width: 290,
        height: 18,
        attributes: TEXT_ATTRIBUTES,
        property: "",
        text: "[ProductName] Setup failed",
        next: "",
    },
    ControlRow {
        dialog: "FatalError",
        control: "Info",
        kind: TEXT,
        x: 15,
        y: 38,
        width: 290,
        height: 44,
        attributes: TEXT_ATTRIBUTES,
        property: "",
        text: "Setup could not complete and your system has not been modified. Click Finish to exit the Setup Wizard.",
        next: "",
    },
    ControlRow {
        dialog: "FatalError",
        control: "Finish",
        kind: PUSH_BUTTON,
        x: 250,
        y: 140,
        width: 55,
        height: 17,
        attributes: BUTTON_ATTRIBUTES,
        property: "",
        text: "&Finish",
        next: "Back",
    },
    ControlRow {
        dialog: "FatalError",
        control: "Back",
        kind: PUSH_BUTTON,
        x: 180,
        y: 140,
        width: 55,
        height: 17,
        attributes: 1,
        property: "",
        text: "&Back",
        next: "Finish",
    },
    // --- Error prompt ------------------------------------------------------
    ControlRow {
        dialog: "ErrorDlg",
        control: "ErrorText",
        kind: TEXT,
        x: 48,
        y: 15,
        width: 205,
        height: 60,
        attributes: 0x20003,
        property: "",
        text: "",
        next: "OK",
    },
    ControlRow {
        dialog: "ErrorDlg",
        control: "OK",
        kind: PUSH_BUTTON,
        x: 100,
        y: 80,
        width: 56,
        height: 17,
        attributes: BUTTON_ATTRIBUTES,
        property: "",
        text: "OK",
        next: "Cancel",
    },
    ControlRow {
        dialog: "ErrorDlg",
        control: "Cancel",
        kind: PUSH_BUTTON,
        x: 100,
        y: 80,
        width: 56,
        height: 17,
        attributes: BUTTON_ATTRIBUTES,
        property: "",
        text: "Cancel",
        next: "Yes",
    },
    ControlRow {
        dialog: "ErrorDlg",
        control: "Yes",
        kind: PUSH_BUTTON,
        x: 100,
        y: 80,
        width: 56,
        height: 17,
        attributes: BUTTON_ATTRIBUTES,
        property: "",
        text: "&Yes",
        next: "No",
    },
    ControlRow {
        dialog: "ErrorDlg",
        control: "No",
        kind: PUSH_BUTTON,
        x: 100,
        y: 80,
        width: 56,
        height: 17,
        attributes: BUTTON_ATTRIBUTES,
        property: "",
        text: "&No",
        next: "Retry",
    },
    ControlRow {
        dialog: "ErrorDlg",
        control: "Retry",
        kind: PUSH_BUTTON,
        x: 100,
        y: 80,
        width: 56,
        height: 17,
        attributes: BUTTON_ATTRIBUTES,
        property: "",
        text: "&Retry",
        next: "Ignore",
    },
    ControlRow {
        dialog: "ErrorDlg",
        control: "Ignore",
        kind: PUSH_BUTTON,
        x: 100,
        y: 80,
        width: 56,
        height: 17,
        attributes: BUTTON_ATTRIBUTES,
        property: "",
        text: "&Ignore",
        next: "Abort",
    },
    ControlRow {
        dialog: "ErrorDlg",
        control: "Abort",
        kind: PUSH_BUTTON,
        x: 100,
        y: 80,
        width: 56,
        height: 17,
        attributes: BUTTON_ATTRIBUTES,
        property: "",
        text: "&Abort",
        next: "OK",
    },
];

const EVENTS: &[EventRow] = &[
    // Install: browse, then install into the chosen folder.
    EventRow {
        dialog: "InstallDlg",
        control: "Change",
        event: "[_BrowseProperty]",
        argument: "[ESP_INSTALLDIR]",
        condition: "",
        ordering: 1,
    },
    EventRow {
        dialog: "InstallDlg",
        control: "Change",
        event: "SpawnDialog",
        argument: "BrowseDlg",
        condition: "",
        ordering: 2,
    },
    EventRow {
        dialog: "InstallDlg",
        control: "Install",
        event: "SetTargetPath",
        argument: "[ESP_INSTALLDIR]",
        condition: "",
        ordering: 1,
    },
    EventRow {
        dialog: "InstallDlg",
        control: "Install",
        event: "EndDialog",
        argument: "Return",
        condition: "",
        ordering: 2,
    },
    EventRow {
        dialog: "InstallDlg",
        control: "Cancel",
        event: "SpawnDialog",
        argument: "CancelDlg",
        condition: "",
        ordering: 1,
    },
    // Browse: navigate, accept or discard.
    EventRow {
        dialog: "BrowseDlg",
        control: "Up",
        event: "DirectoryListUp",
        argument: "0",
        condition: "",
        ordering: 1,
    },
    EventRow {
        dialog: "BrowseDlg",
        control: "OK",
        event: "SetTargetPath",
        argument: "[_BrowseProperty]",
        condition: "",
        ordering: 1,
    },
    EventRow {
        dialog: "BrowseDlg",
        control: "OK",
        event: "EndDialog",
        argument: "Return",
        condition: "",
        ordering: 2,
    },
    EventRow {
        dialog: "BrowseDlg",
        control: "Cancel",
        event: "Reset",
        argument: "0",
        condition: "",
        ordering: 1,
    },
    EventRow {
        dialog: "BrowseDlg",
        control: "Cancel",
        event: "EndDialog",
        argument: "Return",
        condition: "",
        ordering: 2,
    },
    // Maintenance: repair or start removing.

    EventRow {
        dialog: "MaintenanceDlg",
        control: "Repair",
        event: "DoAction",
        argument: "SetReinstallMode",
        condition: "",
        ordering: 1,
    },
    EventRow {
        dialog: "MaintenanceDlg",
        control: "Repair",
        event: "DoAction",
        argument: "SetReinstallAll",
        condition: "",
        ordering: 2,
    },
    EventRow {
        dialog: "MaintenanceDlg",
        control: "Repair",
        event: "EndDialog",
        argument: "Return",
        condition: "",
        ordering: 3,
    },
    EventRow {
        dialog: "MaintenanceDlg",
        control: "Remove",
        event: "NewDialog",
        argument: "RemoveDlg",
        condition: "",
        ordering: 1,
    },
    EventRow {
        dialog: "MaintenanceDlg",
        control: "Cancel",
        event: "SpawnDialog",
        argument: "CancelDlg",
        condition: "",
        ordering: 1,
    },
    // Removal confirmation.
    EventRow {
        dialog: "RemoveDlg",
        control: "RemoveNow",
        event: "DoAction",
        argument: "SetRemoveAll",
        condition: "",
        ordering: 1,
    },
    EventRow {
        dialog: "RemoveDlg",
        control: "RemoveNow",
        event: "EndDialog",
        argument: "Return",
        condition: "",
        ordering: 2,
    },
    EventRow {
        dialog: "RemoveDlg",
        control: "Back",
        event: "NewDialog",
        argument: "MaintenanceDlg",
        condition: "",
        ordering: 1,
    },
    EventRow {
        dialog: "RemoveDlg",
        control: "Cancel",
        event: "SpawnDialog",
        argument: "CancelDlg",
        condition: "",
        ordering: 1,
    },
    // Progress and finish.
    EventRow {
        dialog: "ProgressDlg",
        control: "Cancel",
        event: "SpawnDialog",
        argument: "CancelDlg",
        condition: "",
        ordering: 1,
    },
    EventRow {
        dialog: "ExitDialog",
        control: "Finish",
        event: "EndDialog",
        argument: "Return",
        condition: "",
        ordering: 1,
    },
    // Cancel confirmation.
    EventRow {
        dialog: "CancelDlg",
        control: "Yes",
        event: "EndDialog",
        argument: "Exit",
        condition: "",
        ordering: 1,
    },
    EventRow {
        dialog: "CancelDlg",
        control: "No",
        event: "EndDialog",
        argument: "Return",
        condition: "",
        ordering: 1,
    },
    // Interrupted and failed runs.
    EventRow {
        dialog: "UserExit",
        control: "Finish",
        event: "EndDialog",
        argument: "Exit",
        condition: "",
        ordering: 1,
    },
    EventRow {
        dialog: "FatalError",
        control: "Finish",
        event: "EndDialog",
        argument: "Exit",
        condition: "",
        ordering: 1,
    },
    // Error prompts.
    EventRow {
        dialog: "ErrorDlg",
        control: "OK",
        event: "EndDialog",
        argument: "ErrorOk",
        condition: "",
        ordering: 1,
    },
    EventRow {
        dialog: "ErrorDlg",
        control: "Cancel",
        event: "EndDialog",
        argument: "ErrorCancel",
        condition: "",
        ordering: 1,
    },
    EventRow {
        dialog: "ErrorDlg",
        control: "Yes",
        event: "EndDialog",
        argument: "ErrorYes",
        condition: "",
        ordering: 1,
    },
    EventRow {
        dialog: "ErrorDlg",
        control: "No",
        event: "EndDialog",
        argument: "ErrorNo",
        condition: "",
        ordering: 1,
    },
    EventRow {
        dialog: "ErrorDlg",
        control: "Retry",
        event: "EndDialog",
        argument: "ErrorRetry",
        condition: "",
        ordering: 1,
    },
    EventRow {
        dialog: "ErrorDlg",
        control: "Ignore",
        event: "EndDialog",
        argument: "ErrorIgnore",
        condition: "",
        ordering: 1,
    },
    EventRow {
        dialog: "ErrorDlg",
        control: "Abort",
        event: "EndDialog",
        argument: "ErrorAbort",
        condition: "",
        ordering: 1,
    },
];

/// The wizard steps in the UI sequence. Negative numbers are the final pages
/// Windows Installer shows after the install action.
const UI_SEQUENCE: &[(&str, &str, i32)] = &[
    ("MaintenanceDlg", "Installed", 1296),
    ("InstallDlg", "NOT Installed", 1298),
    ("ProgressDlg", "", 1299),
    ("ExitDialog", "", -1),
    ("UserExit", "", -2),
    ("FatalError", "", -3),
];

const SCHEMAS: &[&str] = &[
    "CREATE TABLE `Dialog` (`Dialog` CHAR(72) NOT NULL, `HCentering` SHORT NOT NULL, `VCentering` SHORT NOT NULL, `Width` SHORT NOT NULL, `Height` SHORT NOT NULL, `Attributes` LONG NOT NULL, `Title` CHAR(128), `Control_First` CHAR(50) NOT NULL, `Control_Default` CHAR(50), `Control_Cancel` CHAR(50) PRIMARY KEY `Dialog`)",
    "CREATE TABLE `Control` (`Dialog_` CHAR(72) NOT NULL, `Control` CHAR(50) NOT NULL, `Type` CHAR(20) NOT NULL, `X` SHORT NOT NULL, `Y` SHORT NOT NULL, `Width` SHORT NOT NULL, `Height` SHORT NOT NULL, `Attributes` LONG NOT NULL, `Property` CHAR(72), `Text` CHAR(0), `Control_Next` CHAR(50), `Help` CHAR(50) PRIMARY KEY `Dialog_`, `Control`)",
    "CREATE TABLE `ControlEvent` (`Dialog_` CHAR(72) NOT NULL, `Control_` CHAR(50) NOT NULL, `Event` CHAR(50) NOT NULL, `Argument` CHAR(255) NOT NULL, `Condition` CHAR(255), `Ordering` SHORT NOT NULL PRIMARY KEY `Dialog_`, `Control_`, `Event`, `Ordering`)",
    "CREATE TABLE `TextStyle` (`TextStyle` CHAR(50) NOT NULL, `FaceName` CHAR(32) NOT NULL, `Size` SHORT NOT NULL, `Color` LONG, `StyleBits` SHORT PRIMARY KEY `TextStyle`)",
    "CREATE TABLE `CustomAction` (`Action` CHAR(72) NOT NULL, `Type` SHORT NOT NULL, `Source` CHAR(72), `Target` CHAR(255), `ExtendedType` LONG PRIMARY KEY `Action`)",
];

/// Windows Installer stores a control's type as its name in the UI tables.
fn control_type(kind: i32) -> &'static str {
    match kind {
        TEXT => "Text",
        PUSH_BUTTON => "PushButton",
        PATH_EDIT => "PathEdit",
        PROGRESS_BAR => "ProgressBar",
        DIRECTORY_LIST => "DirectoryList",
        DIRECTORY_COMBO => "DirectoryCombo",
        _ => "Text",
    }
}

pub fn add(database: &Database) -> Result<(), String> {
    for schema in SCHEMAS {
        database.ddl(schema)?;
    }

    for style in [("ESP_Font", 9, 0), ("ESP_Title", 12, 1)] {
        database.insert(
            "TextStyle",
            &["TextStyle", "FaceName", "Size", "Color", "StyleBits"],
            |record| {
                set_string(record, 1, style.0)?;
                set_string(record, 2, "Segoe UI")?;
                set_number(record, 3, style.1)?;
                set_number(record, 4, 0)?;
                set_number(record, 5, style.2)
            },
        )?;
    }

    // Setting REMOVE/REINSTALL from a dialog needs a property custom action:
    // Windows Installer does not apply those two from a ControlEvent alone.
    for (action, source, target) in [
        ("SetReinstallMode", "REINSTALLMODE", "ecmus"),
        ("SetReinstallAll", "REINSTALL", "ALL"),
        ("SetRemoveAll", "REMOVE", "ALL"),
    ] {
        database.insert(
            "CustomAction",
            &["Action", "Type", "Source", "Target", "ExtendedType"],
            |record| {
                set_string(record, 1, action)?;
                set_number(record, 2, 51)?;
                set_string(record, 3, source)?;
                set_string(record, 4, target)?;
                set_number(record, 5, 0)
            },
        )?;
    }

    for dialog in DIALOGS {
        database.insert(
            "Dialog",
            &[
                "Dialog", "HCentering", "VCentering", "Width", "Height", "Attributes", "Title",
                "Control_First", "Control_Default", "Control_Cancel",
            ],
            |record| {
                set_string(record, 1, dialog.id)?;
                set_number(record, 2, 50)?;
                set_number(record, 3, 50)?;
                set_number(record, 4, dialog.width)?;
                set_number(record, 5, dialog.height)?;
                set_number(record, 6, dialog.attributes)?;
                set_string(record, 7, dialog.title)?;
                set_string(record, 8, dialog.first)?;
                set_string(record, 9, dialog.default)?;
                set_string(record, 10, dialog.cancel)
            },
        )?;
    }

    for control in CONTROLS {
        database.insert(
            "Control",
            &[
                "Dialog_", "Control", "Type", "X", "Y", "Width", "Height", "Attributes",
                "Property", "Text", "Control_Next", "Help",
            ],
            |record| {
                set_string(record, 1, control.dialog)?;
                set_string(record, 2, control.control)?;
                set_string(record, 3, control_type(control.kind))?;
                set_number(record, 4, control.x)?;
                set_number(record, 5, control.y)?;
                set_number(record, 6, control.width)?;
                set_number(record, 7, control.height)?;
                set_number(record, 8, control.attributes)?;
                set_string(record, 9, control.property)?;
                set_string(record, 10, control.text)?;
                set_string(record, 11, control.next)?;
                set_string(record, 12, "")
            },
        )?;
    }

    for event in EVENTS {
        database.insert(
            "ControlEvent",
            &["Dialog_", "Control_", "Event", "Argument", "Condition", "Ordering"],
            |record| {
                set_string(record, 1, event.dialog)?;
                set_string(record, 2, event.control)?;
                set_string(record, 3, event.event)?;
                set_string(record, 4, event.argument)?;
                // An empty condition is not reliably treated as "always" by
                // Windows Installer, so publish "1" instead.
                set_string(record, 5, if event.condition.is_empty() { "1" } else { event.condition })?;
                set_number(record, 6, event.ordering)
            },
        )
        .map_err(|error| {
            format!(
                "{error} (event {}/{}/{} #{})",
                event.dialog, event.control, event.event, event.ordering
            )
        })?;
    }

    for (dialog, condition, sequence) in UI_SEQUENCE {
        database.insert(
            "InstallUISequence",
            &["Action", "Condition", "Sequence"],
            |record| {
                set_string(record, 1, dialog)?;
                set_string(record, 2, condition)?;
                set_number(record, 3, *sequence)
            },
        )?;
    }

    Ok(())
}

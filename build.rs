//! Compile the macOS AppKit/WKWebView shell.
//!
//! The Linux shell is pure Rust (gtk-rs) and needs no build script. On macOS the
//! native window, web view, menus and file panels are written in Objective-C,
//! which keeps the AppKit code idiomatic and small; this script compiles that
//! one file with the system clang and links the required frameworks.

fn main() {
    println!("cargo:rerun-if-changed=src/macos/shell.m");
    println!("cargo:rerun-if-changed=src/macos/shell.h");

    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("macos") {
        return;
    }

    cc::Build::new()
        .file("src/macos/shell.m")
        .flag("-fobjc-arc")
        .flag("-fblocks")
        .warnings(true)
        .compile("mdview_shell");

    for framework in ["Cocoa", "WebKit"] {
        println!("cargo:rustc-link-lib=framework={framework}");
    }
}

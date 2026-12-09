//! Compile the native shell pieces that are not plain Rust.
//!
//! - macOS: `src/macos/shell.m` (AppKit/WKWebView) with the system clang.
//! - Windows: icon and manifest resources for the Win32 executable.
//!
//! The Linux shell is pure Rust (gtk-rs) and needs no build script.

fn main() {
    let target = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();

    println!("cargo:rerun-if-changed=src/macos/shell.m");
    println!("cargo:rerun-if-changed=src/macos/shell.h");
    println!("cargo:rerun-if-changed=assets/windows/app.rc");
    println!("cargo:rerun-if-changed=assets/windows/app.manifest");
    println!("cargo:rerun-if-changed=assets/icon.ico");

    if target == "macos" {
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

    // `embed-resource` is a Windows-only build dependency; the attribute keeps
    // this script compiling on macOS and Linux, where the name does not exist.
    #[cfg(windows)]
    if target == "windows" {
        embed_resource::compile("assets/windows/app.rc", embed_resource::NONE)
            .manifest_optional()
            .expect("failed to compile the Windows icon and manifest resources");
    }
}

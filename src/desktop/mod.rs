//! Document model shared by the macOS and Windows desktop shells.
//!
//! Both platforms host the same offline web UI and expose the same
//! `window.mdtool` API; only the native shell (AppKit/WKWebView or
//! Win32/WebView2) and its `backend` module differ.

pub mod app;

pub use app::App;

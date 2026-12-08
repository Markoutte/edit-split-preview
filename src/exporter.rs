//! Build a self-contained HTML file from rendered preview markup.
//!
//! The preview has already been sanitized by DOMPurify in the webview. Mermaid
//! is inlined as SVG and KaTeX is inlined as HTML, so the export needs no
//! JavaScript. KaTeX's woff2 fonts are embedded as data URIs, making the file
//! work offline.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use base64::Engine;
use regex::Regex;

const MAX_EMBEDDED_IMAGE: u64 = 8 * 1024 * 1024;

fn font_regex() -> &'static Regex {
    static CELL: OnceLock<Regex> = OnceLock::new();
    CELL.get_or_init(|| Regex::new(r"url\(fonts/([A-Za-z0-9._-]+\.woff2)\)").unwrap())
}

fn image_regex() -> &'static Regex {
    static CELL: OnceLock<Regex> = OnceLock::new();
    CELL.get_or_init(|| Regex::new(r#"(?i)(<img\b[^>]*?\bsrc=")([^"]*)(")"#).unwrap())
}

fn read(path: &Path) -> String {
    fs::read_to_string(path).unwrap_or_default()
}

fn inline_katex_fonts(css: &str, vendor: &Path) -> String {
    let engine = base64::engine::general_purpose::STANDARD;
    font_regex()
        .replace_all(css, |captures: &regex::Captures<'_>| {
            let name = &captures[1];
            match fs::read(vendor.join("katex").join("fonts").join(name)) {
                Ok(data) => format!("url(data:font/woff2;base64,{})", engine.encode(data)),
                Err(_) => captures[0].to_string(),
            }
        })
        .into_owned()
}

fn percent_decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            let hex = &value[index + 1..index + 3];
            if let Ok(byte) = u8::from_str_radix(hex, 16) {
                out.push(byte);
                index += 3;
                continue;
            }
        }
        out.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Turn local image references into data URIs so the export is portable.
fn embed_image(src: &str, base_dir: &Path) -> String {
    let scheme = src.split(':').next().unwrap_or("");
    if matches!(scheme, "data" | "http" | "https") {
        return src.to_string();
    }

    let path: PathBuf = if src.starts_with("file://") {
        match crate::files::uri_to_path(src) {
            Some(path) => path,
            None => return src.to_string(),
        }
    } else {
        if src.contains("://") {
            return src.to_string();
        }
        let clean = src.split(['?', '#']).next().unwrap_or(src);
        let decoded = percent_decode(clean);
        let candidate = PathBuf::from(decoded);
        if candidate.is_absolute() {
            candidate
        } else {
            base_dir.join(candidate)
        }
    };

    let Ok(metadata) = fs::metadata(&path) else {
        return src.to_string();
    };
    if !metadata.is_file() || metadata.len() > MAX_EMBEDDED_IMAGE {
        return src.to_string();
    }
    let Ok(data) = fs::read(&path) else {
        return src.to_string();
    };

    let mime = mime_guess::from_path(&path)
        .first_raw()
        .unwrap_or("application/octet-stream");
    let encoded = base64::engine::general_purpose::STANDARD.encode(data);
    format!("data:{mime};base64,{encoded}")
}

fn escape_html(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

pub fn build_export(
    content_html: &str,
    title: &str,
    has_math: bool,
    has_code: bool,
    theme: &str,
    source_path: &str,
    assets: &Path,
) -> String {
    let theme = if theme == "dark" { "dark" } else { "light" };
    let base_dir = if source_path.is_empty() {
        std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
    } else {
        Path::new(source_path)
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from("."))
    };

    let content_html = image_regex()
        .replace_all(content_html, |captures: &regex::Captures<'_>| {
            format!(
                "{}{}{}",
                &captures[1],
                embed_image(&captures[2], &base_dir),
                &captures[3]
            )
        })
        .into_owned();

    let vendor = assets.join("vendor");
    let mut styles = vec![
        read(&assets.join("styles.css")),
        read(&assets.join("export.css")),
    ];

    if has_code {
        let code_theme = if theme == "dark" {
            "github-dark"
        } else {
            "github"
        };
        styles.insert(
            0,
            read(&vendor.join("hljs").join(format!("{code_theme}.min.css"))),
        );
    }
    if has_math {
        let katex_css = read(&vendor.join("katex").join("katex.min.css"));
        styles.insert(0, inline_katex_fonts(&katex_css, &vendor));
    }

    let safe_title = escape_html(if title.is_empty() { "Untitled" } else { title });
    [
        "<!doctype html>".to_string(),
        format!(r#"<html lang="en" data-theme="{theme}">"#),
        "<head>".to_string(),
        r#"<meta charset="utf-8">"#.to_string(),
        r#"<meta name="viewport" content="width=device-width, initial-scale=1">"#.to_string(),
        r#"<meta name="generator" content="Markdown Viewer">"#.to_string(),
        format!("<title>{safe_title}</title>"),
        "<style>".to_string(),
        styles.join("\n"),
        "</style>".to_string(),
        "</head>".to_string(),
        r#"<body class="export">"#.to_string(),
        r#"<article class="markdown-body export-wrap">"#.to_string(),
        content_html,
        "</article>".to_string(),
        "</body>".to_string(),
        "</html>".to_string(),
    ]
    .join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn assets() -> PathBuf {
        crate::assets_dir()
    }

    #[test]
    fn export_inlines_styles_and_fonts() {
        let html = build_export("<p>Hello</p>", "Notes", true, true, "dark", "", &assets());
        assert!(html.starts_with("<!doctype html>"));
        assert!(html.contains(r#"data-theme="dark""#));
        assert!(html.contains("data:font/woff2;base64,"));
        assert!(html.contains("<p>Hello</p>"));
    }

    #[test]
    fn export_embeds_local_images() {
        let dir = std::env::temp_dir().join(format!("mdview-export-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let image = dir.join("pixel.svg");
        fs::write(&image, "<svg xmlns='http://www.w3.org/2000/svg'/>").unwrap();
        let src = crate::files::file_uri(&image);
        let html = build_export(
            &format!(r#"<img src="{src}">"#),
            "Image",
            false,
            false,
            "light",
            "",
            &assets(),
        );
        assert!(html.contains("data:image/svg+xml;base64,"), "{html}");
        let _ = fs::remove_dir_all(dir);
    }
}

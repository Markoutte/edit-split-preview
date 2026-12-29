//! Flat chrome colours for the GTK header bar.

const TEMPLATE: &str = r#"
window.flat-window {
    background-color: @BG@;
}
headerbar.flat-header {
    background-color: @BG@;
    background-image: none;
    border-width: 0;
    box-shadow: none;
    color: @FG@;
    min-height: 46px;
    padding: 0 6px;
}
headerbar.flat-header button {
    background-color: transparent;
    background-image: none;
    border-color: transparent;
    border-width: 0;
    box-shadow: none;
    color: @FG@;
}
headerbar.flat-header button:hover {
    background-color: @HOVER@;
    color: @FG@;
}
headerbar.flat-header button:active {
    background-color: @ACTIVE@;
    color: @FG@;
}
headerbar.flat-header button:checked {
    background-color: @CHECKED@;
    color: @FG@;
}
headerbar.flat-header box.view-mode-group {
    background-color: @GROUP_BG@;
    border-width: 0;
    border-radius: 8px;
    padding: 2px;
}
headerbar.flat-header button.view-mode {
    border-radius: 0;
    margin: 0;
    padding: 0 12px;
    min-height: 24px;
}
headerbar.flat-header button.view-mode-first {
    border-top-left-radius: 6px;
    border-bottom-left-radius: 6px;
}
headerbar.flat-header button.view-mode-last {
    border-top-right-radius: 6px;
    border-bottom-right-radius: 6px;
}
headerbar.flat-header button.view-mode:checked {
    background-color: @CHECKED@;
}
headerbar.flat-header button:disabled {
    color: @DISABLED@;
}
headerbar.flat-header box.window-controls {
    margin-left: 4px;
}
headerbar.flat-header button.window-chip {
    min-width: 30px;
    min-height: 30px;
    padding: 0;
    border-radius: 6px;
}
headerbar.flat-header button.close-chip:hover {
    background-color: #d83b3b;
    color: #ffffff;
}
headerbar.flat-header button.close-chip:active {
    background-color: #b92f2f;
    color: #ffffff;
}
notebook.doc-tabs {
    background-color: @BG@;
    border-width: 0;
    padding: 0;
}
notebook.doc-tabs > header {
    background-color: @BG@;
    background-image: none;
    border-width: 0;
    border-color: transparent;
    box-shadow: none;
    padding: 2px 8px 3px 8px;
}
notebook.doc-tabs > header > tabs > tab {
    min-height: 24px;
    padding: 1px 7px;
    margin: 0 2px 0 0;
    border-width: 0;
    border-radius: 6px;
    background-color: transparent;
    background-image: none;
    box-shadow: none;
    color: @MUTED@;
}
notebook.doc-tabs > header > tabs > tab:hover {
    background-color: @HOVER@;
    color: @FG@;
}
notebook.doc-tabs > header > tabs > tab:checked {
    background-color: @GROUP_BG@;
    color: @FG@;
}
notebook.doc-tabs > header > tabs > tab .tab-label {
    padding: 0;
}
notebook.doc-tabs > header > tabs > tab .tab-label > label {
    color: inherit;
}
notebook.doc-tabs > header > tabs > tab .tab-label > image.tab-pin {
    color: @MUTED@;
}
notebook.doc-tabs > header > tabs > tab:checked .tab-label > image.tab-pin {
    color: @FG@;
}
notebook.doc-tabs button.tab-close {
    min-width: 16px;
    min-height: 16px;
    padding: 0;
    margin: 0;
    border-width: 0;
    border-radius: 4px;
    background-color: transparent;
    background-image: none;
    box-shadow: none;
    color: @MUTED@;
}
notebook.doc-tabs button.tab-close:hover {
    background-color: @HOVER@;
    color: @FG@;
}
notebook.doc-tabs button.tab-close:active {
    background-color: @ACTIVE@;
}
paned.project-paned > separator {
    background-color: @GROUP_BG@;
    min-width: 1px;
}
paned.doc-shell > separator {
    background-color: @GROUP_BG@;
    min-width: 1px;
}
paned.doc-shell > separator:hover {
    background-color: @GROUP_BG@;
}
box.project-sidebar {
    background-color: @BG@;
    border-right: 1px solid @GROUP_BG@;
}
box.project-sidebar-header {
    background-color: transparent;
    border-bottom: 1px solid @GROUP_BG@;
}
label.project-sidebar-title {
    color: @FG@;
    font-weight: 600;
}
button.project-refresh {
    background-color: transparent;
    background-image: none;
    border-width: 0;
    box-shadow: none;
    color: @MUTED@;
    min-width: 24px;
    min-height: 24px;
    padding: 0;
    border-radius: 4px;
}
button.project-refresh:hover {
    background-color: @HOVER@;
    color: @FG@;
}
treeview.project-tree {
    background-color: transparent;
    color: @FG@;
}
treeview.project-tree:hover {
    background-color: @HOVER@;
}
treeview.project-tree:selected {
    background-color: @CHECKED@;
    color: @FG@;
}
"#;

pub fn chrome_css(theme: &str) -> String {
    let (bg, fg, hover, active, checked, disabled, group_bg, muted, accent, sidebar_bg) =
        if theme == "dark" {
            (
                "#0e1116",
                "#e6edf3",
                "rgba(255, 255, 255, 0.075)",
                "rgba(255, 255, 255, 0.12)",
                "rgba(255, 255, 255, 0.14)",
                "rgba(230, 237, 243, 0.32)",
                "rgba(255, 255, 255, 0.055)",
                "#9aa4ae",
                "#2f81f7",
                "#151a21",
            )
        } else {
            (
                "#ffffff",
                "#1b1f24",
                "rgba(0, 0, 0, 0.055)",
                "rgba(0, 0, 0, 0.09)",
                "rgba(0, 0, 0, 0.10)",
                "rgba(27, 31, 36, 0.32)",
                "rgba(0, 0, 0, 0.035)",
                "#57606a",
                "#3584e4",
                "#f7f8fa",
            )
        };

    TEMPLATE
        .replace("@BG@", bg)
        .replace("@FG@", fg)
        .replace("@HOVER@", hover)
        .replace("@ACTIVE@", active)
        .replace("@CHECKED@", checked)
        .replace("@DISABLED@", disabled)
        .replace("@GROUP_BG@", group_bg)
        .replace("@MUTED@", muted)
        .replace("@ACCENT@", accent)
        .replace("@SIDEBAR_BG@", sidebar_bg)
}

//! Folder browser sidebar for project windows on Linux.
//!
//! The tree is populated lazily: a directory gets a placeholder child so the
//! expander is visible, and its entries are read only when the user expands it.

use std::path::{Path, PathBuf};

use gtk::prelude::*;
use gtk::{glib, pango};

use crate::files;

const COL_ICON: i32 = 0;
const COL_NAME: i32 = 1;
const COL_PATH: i32 = 2;
const COL_DIR: i32 = 3;
const COL_LOADED: i32 = 4;

pub struct FileBrowser {
    pub widget: gtk::Box,
    pub tree: gtk::TreeView,
}

impl FileBrowser {
    pub fn new<F>(root: &Path, on_open: F) -> Self
    where
        F: Fn(PathBuf, bool) + 'static,
    {
        let widget = gtk::Box::new(gtk::Orientation::Vertical, 0);
        widget.style_context().add_class("project-sidebar");

        let header = gtk::Box::new(gtk::Orientation::Horizontal, 6);
        header.style_context().add_class("project-sidebar-header");
        header.set_margin_top(7);
        header.set_margin_bottom(7);
        header.set_margin_start(12);
        header.set_margin_end(7);

        let icon = gtk::Image::from_icon_name(Some("folder-open"), gtk::IconSize::Menu);
        header.pack_start(&icon, false, false, 0);

        let title = gtk::Label::new(Some(
            root.file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .filter(|name| !name.is_empty())
                .unwrap_or_else(|| root.to_string_lossy().into_owned())
                .as_str(),
        ));
        title.style_context().add_class("project-sidebar-title");
        title.set_xalign(0.0);
        title.set_ellipsize(pango::EllipsizeMode::End);
        title.set_tooltip_text(Some(&root.to_string_lossy()));
        title.set_hexpand(true);
        header.pack_start(&title, true, true, 0);

        let refresh = gtk::Button::new();
        let refresh_image =
            gtk::Image::from_icon_name(Some("view-refresh-symbolic"), gtk::IconSize::Menu);
        refresh.set_image(Some(&refresh_image));
        refresh.set_relief(gtk::ReliefStyle::None);
        refresh.set_focus_on_click(false);
        refresh.set_tooltip_text(Some("Refresh folder"));
        refresh.style_context().add_class("project-refresh");
        header.pack_end(&refresh, false, false, 0);
        widget.pack_start(&header, false, false, 0);

        let store = gtk::TreeStore::new(&[
            glib::Type::STRING,
            glib::Type::STRING,
            glib::Type::STRING,
            glib::Type::BOOL,
            glib::Type::BOOL,
        ]);

        let tree = gtk::TreeView::with_model(&store);
        tree.style_context().add_class("project-tree");
        tree.set_headers_visible(false);
        tree.set_enable_tree_lines(false);
        tree.set_level_indentation(14);
        tree.set_show_expanders(true);
        tree.set_tooltip_column(COL_PATH);

        let selection = tree.selection();
        selection.set_mode(gtk::SelectionMode::Single);

        let icon_column = gtk::TreeViewColumn::new();
        let icon_renderer = gtk::CellRendererPixbuf::new();
        icon_renderer.set_property("xpad", 2u32);
        CellLayoutExt::pack_start(&icon_column, &icon_renderer, false);
        CellLayoutExt::add_attribute(&icon_column, &icon_renderer, "icon-name", COL_ICON);
        icon_column.set_sizing(gtk::TreeViewColumnSizing::Autosize);
        tree.append_column(&icon_column);

        let name_column = gtk::TreeViewColumn::new();
        let name_renderer = gtk::CellRendererText::new();
        CellLayoutExt::pack_start(&name_column, &name_renderer, false);
        CellLayoutExt::add_attribute(&name_column, &name_renderer, "text", COL_NAME);
        name_column.set_sizing(gtk::TreeViewColumnSizing::Fixed);
        name_column.set_fixed_width(220);
        tree.append_column(&name_column);
        tree.set_size_request(240, -1);

        let max_name_width = std::rc::Rc::new(std::cell::Cell::new(220));

        let scroller = gtk::ScrolledWindow::new(None::<&gtk::Adjustment>, None::<&gtk::Adjustment>);
        scroller.set_policy(gtk::PolicyType::Automatic, gtk::PolicyType::Automatic);
        scroller.set_vexpand(true);
        scroller.set_hexpand(true);
        scroller.add(&tree);
        widget.pack_start(&scroller, true, true, 0);

        populate_root(&store, root, &name_column, &max_name_width);
        widget.show_all();

        {
            let root = root.to_path_buf();
            let store = store.clone();
            let column = name_column.clone();
            let max_width = max_name_width.clone();
            refresh.connect_clicked(move |_| {
                max_width.set(220);
                column.set_fixed_width(220);
                if let Some(tree) = column.tree_view() {
                    tree.set_size_request(240, -1);
                }
                populate_root(&store, &root, &column, &max_width);
            });
        }

        {
            let store = store.clone();
            let column = name_column.clone();
            let max_width = max_name_width.clone();
            tree.connect_row_expanded(move |tree, iter, path| {
                set_row_icon(&store, iter, "folder-open");
                let is_dir = store.value(iter, COL_DIR).get::<bool>().unwrap_or(false);
                let loaded = store.value(iter, COL_LOADED).get::<bool>().unwrap_or(false);
                let folder = store
                    .value(iter, COL_PATH)
                    .get::<String>()
                    .unwrap_or_default();
                if !is_dir || loaded {
                    return;
                }
                populate_dir(&store, iter, Path::new(&folder), &column, &max_width);
                store.set(iter, &[(COL_LOADED as u32, &true)]);
                // Removing the placeholder child can make GTK collapse the row;
                // expand it again now that the real entries are in the model.
                tree.expand_row(path, false);
            });
        }
        {
            let store = store.clone();
            tree.connect_row_collapsed(move |_, iter, _| {
                set_row_icon(&store, iter, "folder");
            });
        }
        {
            let store_row = store.clone();
            let store_click = store.clone();
            let on_open = std::rc::Rc::new(on_open);
            let on_open_row = on_open.clone();
            tree.connect_row_activated(move |tree, path, _| {
                let Some(iter) = store_row.iter(path) else {
                    return;
                };
                let is_dir = store_row
                    .value(&iter, COL_DIR)
                    .get::<bool>()
                    .unwrap_or(false);
                if is_dir {
                    if tree.row_expanded(path) {
                        tree.collapse_row(path);
                    } else {
                        tree.expand_row(path, false);
                    }
                    return;
                }
                let file = store_row
                    .value(&iter, COL_PATH)
                    .get::<String>()
                    .unwrap_or_default();
                if !file.is_empty() {
                    on_open_row(PathBuf::from(file), false);
                }
            });
            let press_position = std::rc::Rc::new(std::cell::Cell::new(None::<(f64, f64)>));
            let press_for_press = press_position.clone();
            tree.connect_button_press_event(move |_, event| {
                if event.button() == 1 {
                    press_for_press.set(Some(event.position()));
                }
                glib::Propagation::Proceed
            });
            let press_for_release = press_position.clone();
            tree.connect_button_release_event(move |tree, event| {
                let Some((press_x, press_y)) = press_for_release.take() else {
                    return glib::Propagation::Proceed;
                };
                let (x, y) = event.position();
                if (x - press_x).abs() > 4.0 || (y - press_y).abs() > 4.0 {
                    return glib::Propagation::Proceed;
                }
                if event.button() != 1 {
                    return glib::Propagation::Proceed;
                }
                let Some((Some(path), _, _, _)) = tree.path_at_pos(x as i32, y as i32) else {
                    return glib::Propagation::Proceed;
                };
                let Some(iter) = store_click.iter(&path) else {
                    return glib::Propagation::Proceed;
                };
                let is_dir = store_click
                    .value(&iter, COL_DIR)
                    .get::<bool>()
                    .unwrap_or(false);
                if is_dir {
                    return glib::Propagation::Proceed;
                }
                let file = store_click
                    .value(&iter, COL_PATH)
                    .get::<String>()
                    .unwrap_or_default();
                if !file.is_empty() {
                    on_open(PathBuf::from(file), true);
                }
                glib::Propagation::Proceed
            });
        }

        Self { widget, tree }
    }
}

fn set_row_icon(store: &gtk::TreeStore, iter: &gtk::TreeIter, icon: &str) {
    store.set(iter, &[(COL_ICON as u32, &icon)]);
}

fn populate_root(
    store: &gtk::TreeStore,
    root: &Path,
    column: &gtk::TreeViewColumn,
    max_width: &std::rc::Rc<std::cell::Cell<i32>>,
) {
    while let Some(iter) = store.iter_first() {
        store.remove(&iter);
    }
    add_directory_contents(store, None, root, column, max_width);
}

fn populate_dir(
    store: &gtk::TreeStore,
    parent: &gtk::TreeIter,
    path: &Path,
    column: &gtk::TreeViewColumn,
    max_width: &std::rc::Rc<std::cell::Cell<i32>>,
) {
    while let Some(child) = store.iter_children(Some(parent)) {
        store.remove(&child);
    }
    add_directory_contents(store, Some(parent), path, column, max_width);
}

fn tree_depth(store: &gtk::TreeStore, iter: &gtk::TreeIter) -> i32 {
    let mut depth = 0;
    let mut current = iter.clone();
    while let Some(parent) = store.iter_parent(&current) {
        depth += 1;
        current = parent;
    }
    depth
}

fn add_directory_contents(
    store: &gtk::TreeStore,
    parent: Option<&gtk::TreeIter>,
    directory: &Path,
    column: &gtk::TreeViewColumn,
    max_width: &std::rc::Rc<std::cell::Cell<i32>>,
) {
    let Ok(read_dir) = std::fs::read_dir(directory) else {
        return;
    };
    let mut entries: Vec<PathBuf> = read_dir.flatten().map(|entry| entry.path()).collect();
    entries.sort_by(|a, b| {
        let a_dir = a.is_dir();
        let b_dir = b.is_dir();
        let a_name = a
            .file_name()
            .map(|name| name.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        let b_name = b
            .file_name()
            .map(|name| name.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        b_dir.cmp(&a_dir).then_with(|| a_name.cmp(&b_name))
    });
    let depth = parent
        .map(|parent| tree_depth(store, parent) + 1)
        .unwrap_or(0);

    for path in entries {
        let name = path
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default();
        let estimated = 100 + depth * 16 + name.chars().count() as i32 * 8;
        if estimated > max_width.get() {
            max_width.set(estimated);
            column.set_fixed_width(estimated);
            if let Some(tree) = column.tree_view() {
                tree.set_size_request(estimated + 24, -1);
            }
        }
        let is_dir = path.is_dir();
        let icon = if is_dir { "folder" } else { file_icon(&path) };
        let row = store.append(parent);
        store.set(
            &row,
            &[
                (COL_ICON as u32, &icon),
                (COL_NAME as u32, &name),
                (COL_PATH as u32, &path.to_string_lossy().to_string()),
                (COL_DIR as u32, &is_dir),
                (COL_LOADED as u32, &false),
            ],
        );
        if is_dir {
            // Placeholder so GTK draws the expander before the folder is read.
            store.append(Some(&row));
        }
    }
}

fn file_icon(path: &Path) -> &'static str {
    if files::is_markdownish(path) || files::is_csvish(path) || files::is_todoish(path) {
        return "text-x-generic";
    }
    if matches!(
        path.extension()
            .map(|ext| ext.to_string_lossy().to_lowercase())
            .as_deref(),
        Some("png" | "jpg" | "jpeg" | "gif" | "bmp" | "webp" | "svg" | "ico")
    ) {
        return "image-x-generic";
    }
    "text-x-script"
}

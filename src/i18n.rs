//! Native-side strings for the desktop shells.
//!
//! The web UI keeps its own catalog in `assets/i18n-*.js`. Native menus and
//! dialogs live in Rust (and, on macOS, in the Objective-C shell), so they need
//! a small table of their own. English is the source language; the chosen
//! language arrives from the page through the bridge.

use std::sync::atomic::{AtomicU8, Ordering};

static LOCALE: AtomicU8 = AtomicU8::new(0);

const ENGLISH: u8 = 0;
const RUSSIAN: u8 = 1;
const CHINESE: u8 = 2;

/// Store the resolved UI language (`en`, `ru` or `zh`).
pub fn set_locale(tag: &str) {
    let value = if tag.starts_with("ru") {
        RUSSIAN
    } else if tag.starts_with("zh") {
        CHINESE
    } else {
        ENGLISH
    };
    LOCALE.store(value, Ordering::Relaxed);
}

fn russian(key: &str) -> Option<&'static str> {
    Some(match key {
        // Application, File, Edit, View, Window and Help menus.
        "About ESP" => "Об ESP",
        "Settings…" => "Настройки…",
        "Services" => "Службы",
        "Hide ESP" => "Скрыть ESP",
        "Hide Others" => "Скрыть остальные",
        "Show All" => "Показать все",
        "Quit ESP" => "Завершить ESP",
        "File" => "Файл",
        "New File" => "Новый файл",
        "New Window" => "Новое окно",
        "New window" => "Новое окно",
        "New Tab" => "Новая вкладка",
        "New Document…" => "Новый документ…",
        "Open…" => "Открыть…",
        "Open Folder…" => "Открыть папку…",
        "Save" => "Сохранить",
        "Save As…" => "Сохранить как…",
        "Reload from Disk" => "Перезагрузить с диска",
        "Reload from disk" => "Перезагрузить с диска",
        "Export as HTML…" => "Экспортировать как HTML…",
        "Close" => "Закрыть",
        "Edit" => "Правка",
        "Undo" => "Отменить",
        "Redo" => "Повторить",
        "Cut" => "Вырезать",
        "Copy" => "Копировать",
        "Paste" => "Вставить",
        "Select All" => "Выделить всё",
        "View" => "Вид",
        "Editor Only" => "Только редактор",
        "Split View" => "Раздельный вид",
        "Preview Only" => "Только просмотр",
        "Toggle Light / Dark Theme" => "Переключить светлую/тёмную тему",
        "Use System Appearance" => "Использовать системное оформление",
        "Zoom In" => "Увеличить",
        "Zoom Out" => "Уменьшить",
        "Actual Size" => "Реальный размер",
        "Toggle Full Screen" => "Переключить полноэкранный режим",
        "Keyboard Shortcuts" => "Горячие клавиши",
        "Window" => "Окно",
        "Minimize" => "Свернуть",
        "Zoom" => "Развернуть",
        "Bring All to Front" => "Вывести все на передний план",
        "Help" => "Справка",
        "Fullscreen" => "Полный экран",
        // Dialog buttons and titles.
        "OK" => "ОК",
        "Save All" => "Сохранить все",
        "Discard" => "Не сохранять",
        "Discard Changes" => "Не сохранять",
        "Discard All" => "Не сохранять все",
        "Cancel" => "Отмена",
        "Save File" => "Сохранить файл",
        "Export as HTML" => "Экспортировать как HTML",
        "Export Footnotes" => "Экспортировать сноски",
        "Export footnotes archive" => "Экспортировать архив сносок",
        "Open Folder" => "Открыть папку",
        "Open File" => "Открыть файл",
        "Open Second File" => "Открыть второй файл",
        "Open" => "Открыть",
        "Export" => "Экспортировать",
        "Import" => "Импортировать",
        "Import footnotes" => "Импортировать сноски",
        "All files" => "Все файлы",
        "HTML files" => "Файлы HTML",
        "CSV tables" => "Таблицы CSV",
        "Text files" => "Текстовые файлы",
        "Markdown, CSV, Todo and DOT files" => "Файлы Markdown, CSV, Todo и DOT",
        "Markdown files" => "Файлы Markdown",
        "CSV and TSV files" => "Файлы CSV и TSV",
        "Todo.txt files" => "Файлы Todo.txt",
        "Graphviz DOT files" => "Файлы Graphviz DOT",
        "Markdown" => "Markdown",
        "Todo.txt" => "Todo.txt",
        "Graphviz DOT" => "Graphviz DOT",
        "HTML" => "HTML",
        // Prompts.
        "Save changes to “{name}”?" => "Сохранить изменения в «{name}»?",
        "Save changes to “{name}” before closing?" => "Сохранить изменения в «{name}» перед закрытием?",
        "Save changes to 1 document before closing?" => "Сохранить изменения в 1 документе перед закрытием?",
        "Save changes to {count} documents before closing?" => "Сохранить изменения в {count} документах перед закрытием?",
        "Save changes to “{name}” before opening another file?" => "Сохранить изменения в «{name}» перед открытием другого файла?",
        "Save changes to “{name}” before reloading from disk?" => "Сохранить изменения в «{name}» перед перезагрузкой с диска?",
        "Save changes to “{name}” before quitting?" => "Сохранить изменения в «{name}» перед завершением?",
        "Save changes to {count} documents before quitting?" => "Сохранить изменения в {count} документах перед завершением?",
        "Your changes will be lost if you don’t save them before closing this tab." => "Изменения будут потеряны, если не сохранить их перед закрытием вкладки.",
        "Your changes will be lost if you don’t save them before opening another file." => "Изменения будут потеряны, если не сохранить их перед открытием другого файла.",
        "Your changes will be lost if you don’t save them before reloading from disk." => "Изменения будут потеряны, если не сохранить их перед перезагрузкой с диска.",
        "Your changes will be lost if you don’t save them." => "Изменения будут потеряны, если их не сохранить.",
        "Your changes will be lost if you don’t save them before {description}." => "Изменения будут потеряны, если не сохранить их перед {description}.",
        "closing this tab" => "закрытием этой вкладки",
        "opening another file" => "открытием другого файла",
        "reloading from disk" => "перезагрузкой с диска",
        // Alerts.
        "The interface could not be loaded" => "Не удалось загрузить интерфейс",
        "Could not load the interface" => "Не удалось загрузить интерфейс",
        "Could not save the file" => "Не удалось сохранить файл",
        "Could not export the file" => "Не удалось экспортировать файл",
        "Could not open the file" => "Не удалось открыть файл",
        "A fast, native Markdown, CSV, todo.txt and Graphviz DOT reader and editor with live Mermaid diagrams, LaTeX math, CSV tables and a split preview." => "Быстрое нативное приложение для чтения и редактирования Markdown, CSV, todo.txt и Graphviz DOT с живыми диаграммами Mermaid, формулами LaTeX, таблицами CSV и раздельным просмотром.",
        "Version {version}" => "Версия {version}",
        "A fast, native Markdown, CSV, todo.txt and Graphviz DOT reader and editor." => "Быстрое нативное приложение для чтения и редактирования Markdown, CSV, todo.txt и Graphviz DOT.",
        "Rendering: marked, DOMPurify, KaTeX, Mermaid, Graphviz, Vis.js and CodeMirror." => "Рендеринг: marked, DOMPurify, KaTeX, Mermaid, Graphviz, Vis.js и CodeMirror.",
        "Web view: Microsoft Edge WebView2." => "Веб-представление: Microsoft Edge WebView2.",
        "MIT licensed." => "Лицензия MIT.",
        _ => return None,
    })
}

fn chinese(key: &str) -> Option<&'static str> {
    Some(match key {
        "About ESP" => "关于 ESP",
        "Settings…" => "设置…",
        "Services" => "服务",
        "Hide ESP" => "隐藏 ESP",
        "Hide Others" => "隐藏其他",
        "Show All" => "全部显示",
        "Quit ESP" => "退出 ESP",
        "File" => "文件",
        "New File" => "新建文件",
        "New Window" => "新建窗口",
        "New window" => "新建窗口",
        "New Tab" => "新建标签页",
        "New Document…" => "新建文档…",
        "Open…" => "打开…",
        "Open Folder…" => "打开文件夹…",
        "Save" => "保存",
        "Save As…" => "另存为…",
        "Reload from Disk" => "从磁盘重新加载",
        "Reload from disk" => "从磁盘重新加载",
        "Export as HTML…" => "导出为 HTML…",
        "Close" => "关闭",
        "Edit" => "编辑",
        "Undo" => "撤销",
        "Redo" => "重做",
        "Cut" => "剪切",
        "Copy" => "复制",
        "Paste" => "粘贴",
        "Select All" => "全选",
        "View" => "视图",
        "Editor Only" => "仅编辑器",
        "Split View" => "分屏视图",
        "Preview Only" => "仅预览",
        "Toggle Light / Dark Theme" => "切换浅色/深色主题",
        "Use System Appearance" => "使用系统外观",
        "Zoom In" => "放大",
        "Zoom Out" => "缩小",
        "Actual Size" => "实际大小",
        "Toggle Full Screen" => "切换全屏",
        "Keyboard Shortcuts" => "键盘快捷键",
        "Window" => "窗口",
        "Minimize" => "最小化",
        "Zoom" => "缩放",
        "Bring All to Front" => "前置全部窗口",
        "Help" => "帮助",
        "Fullscreen" => "全屏",
        "OK" => "确定",
        "Save All" => "全部保存",
        "Discard" => "不保存",
        "Discard Changes" => "不保存",
        "Discard All" => "全部不保存",
        "Cancel" => "取消",
        "Save File" => "保存文件",
        "Export as HTML" => "导出为 HTML",
        "Export Footnotes" => "导出脚注",
        "Export footnotes archive" => "导出脚注归档",
        "Open Folder" => "打开文件夹",
        "Open File" => "打开文件",
        "Open Second File" => "打开第二个文件",
        "Open" => "打开",
        "Export" => "导出",
        "Import" => "导入",
        "Import footnotes" => "导入脚注",
        "All files" => "所有文件",
        "HTML files" => "HTML 文件",
        "CSV tables" => "CSV 表格",
        "Text files" => "文本文件",
        "Markdown, CSV, Todo and DOT files" => "Markdown、CSV、Todo 和 DOT 文件",
        "Markdown files" => "Markdown 文件",
        "CSV and TSV files" => "CSV 和 TSV 文件",
        "Todo.txt files" => "Todo.txt 文件",
        "Graphviz DOT files" => "Graphviz DOT 文件",
        "Markdown" => "Markdown",
        "Todo.txt" => "Todo.txt",
        "Graphviz DOT" => "Graphviz DOT",
        "HTML" => "HTML",
        "Save changes to “{name}”?" => "保存对“{name}”的更改？",
        "Save changes to “{name}” before closing?" => "关闭前保存对“{name}”的更改？",
        "Save changes to 1 document before closing?" => "关闭前保存 1 个文档的更改？",
        "Save changes to {count} documents before closing?" => "关闭前保存 {count} 个文档的更改？",
        "Save changes to “{name}” before opening another file?" => "打开另一个文件前保存对“{name}”的更改？",
        "Save changes to “{name}” before reloading from disk?" => "从磁盘重新加载前保存对“{name}”的更改？",
        "Save changes to “{name}” before quitting?" => "退出前保存对“{name}”的更改？",
        "Save changes to {count} documents before quitting?" => "退出前保存 {count} 个文档的更改？",
        "Your changes will be lost if you don’t save them before closing this tab." => "如果不保存，关闭此标签页后您的更改将丢失。",
        "Your changes will be lost if you don’t save them before opening another file." => "如果不保存，打开另一个文件后您的更改将丢失。",
        "Your changes will be lost if you don’t save them before reloading from disk." => "如果不保存，从磁盘重新加载后您的更改将丢失。",
        "Your changes will be lost if you don’t save them." => "如果不保存，您的更改将丢失。",
        "Your changes will be lost if you don’t save them before {description}." => "如果不保存，{description}后您的更改将丢失。",
        "closing this tab" => "关闭此标签页",
        "opening another file" => "打开另一个文件",
        "reloading from disk" => "从磁盘重新加载",
        "The interface could not be loaded" => "无法加载界面",
        "Could not load the interface" => "无法加载界面",
        "Could not save the file" => "无法保存文件",
        "Could not export the file" => "无法导出文件",
        "Could not open the file" => "无法打开文件",
        "A fast, native Markdown, CSV, todo.txt and Graphviz DOT reader and editor with live Mermaid diagrams, LaTeX math, CSV tables and a split preview." => "快速、原生的 Markdown、CSV、todo.txt 和 Graphviz DOT 阅读与编辑工具，支持实时 Mermaid 图表、LaTeX 数学公式、CSV 表格和分屏预览。",
        "Version {version}" => "版本 {version}",
        "A fast, native Markdown, CSV, todo.txt and Graphviz DOT reader and editor." => "快速、原生的 Markdown、CSV、todo.txt 和 Graphviz DOT 阅读与编辑工具。",
        "Rendering: marked, DOMPurify, KaTeX, Mermaid, Graphviz, Vis.js and CodeMirror." => "渲染：marked、DOMPurify、KaTeX、Mermaid、Graphviz、Vis.js 和 CodeMirror。",
        "Web view: Microsoft Edge WebView2." => "Web 视图：Microsoft Edge WebView2。",
        "MIT licensed." => "MIT 许可。",
        _ => return None,
    })
}

/// Translate an English native-UI string. Unknown keys are returned unchanged.
pub fn tr(key: &'static str) -> &'static str {
    match LOCALE.load(Ordering::Relaxed) {
        RUSSIAN => russian(key).unwrap_or(key),
        CHINESE => chinese(key).unwrap_or(key),
        _ => key,
    }
}

/// Same lookup for keys whose lifetime is not static (native bridge payloads).
#[cfg_attr(target_os = "windows", allow(dead_code))]
pub fn tr_owned(key: &str) -> String {
    let found = match LOCALE.load(Ordering::Relaxed) {
        RUSSIAN => russian(key),
        CHINESE => chinese(key),
        _ => None,
    };
    found.unwrap_or(key).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn translates_and_falls_back() {
        set_locale("ru");
        assert_eq!(tr("Save"), "Сохранить");
        assert_eq!(tr("New Window"), "Новое окно");
        assert_eq!(tr("not a known key"), "not a known key");
        set_locale("zh");
        assert_eq!(tr("Save"), "保存");
        assert_eq!(tr("File"), "文件");
        assert_eq!(tr("New File"), "新建文件");
        assert_eq!(tr("New Window"), "新建窗口");
        assert_eq!(tr("Close document"), "Close document");
        set_locale("en");
        assert_eq!(tr("Save"), "Save");
    }
}

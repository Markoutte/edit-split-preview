/*
 * macOS shell for ESP.
 *
 * AppKit owns the window, the flat header, the tab strip, the menu bar and the
 * file panels. All document state (tabs, dirty flags, save pipeline, bridge
 * protocol) lives in Rust (src/macos/); the two sides talk over this small
 * C interface.
 *
 * Every function here runs on the main thread.
 */

#ifndef MDVIEW_SHELL_H
#define MDVIEW_SHELL_H

#include <stddef.h>
#include <stdint.h>

/* Commands shared with src/macos/backend.rs. Keep the two lists in sync. */
enum {
    MDV_CMD_NEW = 1,
    MDV_CMD_OPEN,
    MDV_CMD_SAVE,
    MDV_CMD_SAVE_AS,
    MDV_CMD_RELOAD,
    MDV_CMD_EXPORT,
    MDV_CMD_FULLSCREEN,
    MDV_CMD_SHORTCUTS,
    MDV_CMD_ABOUT,
    MDV_CMD_CLOSE_TAB,
    MDV_CMD_SELECT_TAB,
    MDV_CMD_MODE_EDIT,
    MDV_CMD_MODE_SPLIT,
    MDV_CMD_MODE_PREVIEW,
    MDV_CMD_TOGGLE_THEME,
    MDV_CMD_ZOOM_IN,
    MDV_CMD_ZOOM_OUT,
    MDV_CMD_ZOOM_RESET,
    MDV_CMD_UNDO,
    MDV_CMD_REDO,
    MDV_CMD_SELECT_ALL,
    MDV_CMD_SYSTEM_THEME,
    MDV_CMD_NEW_TAB,
    MDV_CMD_SETTINGS,
    MDV_CMD_OPEN_FOLDER,
    MDV_CMD_NEW_WINDOW,
};

/* ------------------------------------------------------------------------- *
 * Shell entry points, called from Rust.
 * ------------------------------------------------------------------------- */

void mdv_run_app(int debug);
void mdv_set_app_icon(const char *path);

void mdv_window_create(uint64_t win);
void mdv_window_present(uint64_t win);
void mdv_window_close(uint64_t win);
void mdv_window_action(uint64_t win, const char *action);
int mdv_window_is_maximized(uint64_t win);
int mdv_window_get_frame(uint64_t win, double *x, double *y, double *width, double *height);
void mdv_window_set_frame(uint64_t win, double x, double y, double width, double height);
void mdv_window_set_title(uint64_t win, const char *title);
void mdv_set_language(const char *locale);
void mdv_window_toggle_fullscreen(uint64_t win);
void mdv_window_set_doc_state(uint64_t win, int has_doc, int has_path, int dirty, int save_enabled);
void mdv_window_sync_mode(uint64_t win, const char *mode);
void mdv_window_set_mode_visible(uint64_t win, int visible);
void mdv_window_apply_theme(uint64_t win, const char *theme);
void mdv_window_set_header_transparent(uint64_t win, int transparent);

void mdv_tab_create(uint64_t win, uint64_t tab, const char *index_uri);
void mdv_tab_load(uint64_t win, uint64_t tab, const char *uri);
void mdv_tab_remove(uint64_t win, uint64_t tab);
void mdv_tab_select(uint64_t win, uint64_t tab);
void mdv_tab_update(uint64_t win, uint64_t tab, const char *title, int dirty,
                    const char *tooltip);
void mdv_tab_reorder(uint64_t win, uint64_t tab, uint32_t index);
void mdv_tab_set_pinned(uint64_t win, uint64_t tab, int pinned);
void mdv_tab_set_bar_visible(uint64_t win, int visible);
void mdv_tab_set_zoom(uint64_t win, uint64_t tab, double zoom);
void mdv_tab_set_background(uint64_t win, uint64_t tab, const char *color);
void mdv_tab_focus(uint64_t win, uint64_t tab);
void mdv_tab_eval(uint64_t win, uint64_t tab, const char *script, uint64_t req,
                  int return_string);
void mdv_tab_watch(uint64_t win, uint64_t tab, const char *path);
void mdv_tab_unwatch(uint64_t win, uint64_t tab);

void mdv_dialog_open(uint64_t win, uint64_t req, const char *dir);
void mdv_dialog_folder(uint64_t win, uint64_t req, const char *dir);
void mdv_dialog_save(uint64_t win, uint64_t req, const char *dir,
                     const char *name, const char *ext, const char *title);
void mdv_dialog_confirm(uint64_t win, uint64_t req, const char *title,
                        const char *detail, const char *accept,
                        const char *reject, const char *cancel);
void mdv_dialog_alert(uint64_t win, const char *title, const char *detail);

void mdv_open_external(const char *uri);
void mdv_show_about(const char *version);
int mdv_system_is_dark(void);
void mdv_later(uint64_t req, int ms);
void mdv_app_terminate(void);

/* ------------------------------------------------------------------------- *
 * Rust callbacks, implemented in src/macos/mod.rs.
 * ------------------------------------------------------------------------- */

void mdv_rust_launch(void);
void mdv_rust_open_uri(uint64_t win, const char *uri);
void mdv_rust_tab_ready(uint64_t win, uint64_t tab);
void mdv_rust_tab_failed(uint64_t win, uint64_t tab, const char *message);
void mdv_rust_tab_move(uint64_t win, uint64_t tab, uint32_t index);
void mdv_rust_tab_set_pinned(uint64_t win, uint64_t tab, int pinned);
void mdv_rust_bridge(uint64_t win, uint64_t tab, const char *json);
void mdv_rust_js_result(uint64_t req, const char *value, int ok);
void mdv_rust_dialog_path(uint64_t req, const char *path);
void mdv_rust_dialog_answer(uint64_t req, int answer);
void mdv_rust_command(uint64_t win, uint64_t tab, int command);
void mdv_rust_file_changed(uint64_t win, uint64_t tab);
void mdv_rust_window_should_close(uint64_t win);
void mdv_rust_window_closed(uint64_t win);
int mdv_rust_quit_request(void);
void mdv_rust_timer(uint64_t req);
void mdv_rust_system_theme_changed(int dark);
size_t mdv_rust_translate(const char *key, char *out, size_t out_len);

#endif /* MDVIEW_SHELL_H */
